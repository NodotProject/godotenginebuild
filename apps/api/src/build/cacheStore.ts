import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { CacheKeyInput } from "@godotbuild/shared";
import { config } from "../config.js";
import { paths } from "../paths.js";

export interface BuildMeta {
  artifactFilename: string;
  sizeBytes: number;
  sha256: string;
  completedAt: string;
}
const isKey = (key: string) => /^[a-f0-9]{64}$/.test(key);
export function readMeta(key: string): BuildMeta | null {
  if (!isKey(key)) return null;
  try {
    if (!fs.statSync(paths.buildComplete(key)).isFile()) return null;
    const meta = JSON.parse(fs.readFileSync(paths.buildMeta(key), "utf8")) as BuildMeta;
    const artifact = fs.statSync(paths.buildArtifact(key));
    if (!artifact.isFile() || !meta || !Number.isSafeInteger(meta.sizeBytes) || meta.sizeBytes <= 0 ||
        artifact.size !== meta.sizeBytes || !/^[a-f0-9]{64}$/.test(meta.sha256) ||
        !/^[a-zA-Z0-9._-]+\.zip$/.test(meta.artifactFilename)) return null;
    return meta;
  } catch { return null; }
}

export function isCached(key: string): boolean { return readMeta(key) !== null; }
export function downloadUrl(key: string): string { return `/api/builds/${key}/download`; }

async function checksum(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

interface CacheEntry { key: string; size: number; time: number; }
async function evictFor(bytes: number, except: string): Promise<void> {
  const limit = config.buildCacheLimitGiB * 1024 ** 3;
  if (bytes > limit) throw new Error("Bundle exceeds the configured cache limit.");
  const entries: CacheEntry[] = [];
  for (const item of await fsp.readdir(paths.builds, { withFileTypes: true })) {
    if (!item.isDirectory() || !isKey(item.name) || item.name === except) continue;
    const meta = readMeta(item.name);
    if (!meta) continue;
    entries.push({ key: item.name, size: meta.sizeBytes, time: Date.parse(meta.completedAt) || 0 });
  }
  entries.sort((a,b) => a.time - b.time);
  let total = bytes + entries.reduce((sum,e) => sum + e.size, 0);
  for (const entry of entries) {
    if (total <= limit) break;
    await fsp.rm(paths.buildDir(entry.key), { recursive: true, force: true });
    total -= entry.size;
  }
}

/** Cache entries become visible only after all files have been written and the
 * completed staging directory is renamed atomically into the hash path. */
export async function publishBuild(key: string, manifest: CacheKeyInput, artifact: string, logFile: string): Promise<BuildMeta> {
  if (!isKey(key)) throw new Error("Invalid cache key");
  const stat = await fsp.stat(artifact);
  if (!stat.isFile() || stat.size <= 0) throw new Error("Missing bundle artifact");
  const meta: BuildMeta = {
    artifactFilename: `godot-${manifest.godotVersion}-templates-${key.slice(0,12)}.zip`,
    sizeBytes: stat.size,
    sha256: await checksum(artifact),
    completedAt: new Date().toISOString(),
  };
  if (!/^[a-zA-Z0-9._-]+\.zip$/.test(meta.artifactFilename)) throw new Error("Invalid artifact filename");
  const existing = readMeta(key);
  if (existing) return existing;
  const stage = await fsp.mkdtemp(path.join(paths.builds, ".publish-"));
  try {
    await fsp.copyFile(artifact, path.join(stage, "artifact"));
    await fsp.copyFile(logFile, path.join(stage, "build.log"));
    await fsp.writeFile(path.join(stage, "artifact.sha256"), `${meta.sha256}  ${meta.artifactFilename}\n`);
    await fsp.writeFile(path.join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
    await fsp.writeFile(path.join(stage, "meta.json"), JSON.stringify(meta, null, 2));
    await fsp.writeFile(path.join(stage, ".complete"), "");
    await evictFor(meta.sizeBytes, key);
    // An invalid/incomplete old entry is not served and can safely be replaced.
    await fsp.rm(paths.buildDir(key), { recursive: true, force: true });
    await fsp.rename(stage, paths.buildDir(key));
    return meta;
  } finally { await fsp.rm(stage, { recursive: true, force: true }); }
}

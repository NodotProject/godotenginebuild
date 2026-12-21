import fs from "node:fs/promises";
import path from "node:path";
import { parseStableTag } from "@godotbuild/shared";
import { config } from "../config.js";
import { paths } from "../paths.js";
import { isSupportedVersion } from "../catalog/versionService.js";
import { run } from "../util/proc.js";

const inflight = new Map<string, Promise<string>>();
const gitEnv = {
  PATH: process.env.PATH,
  LANG: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await run("git", args, { cwd, env: gitEnv });
  if (result.code !== 0) throw new Error("Godot source operation failed: " + result.stderr.slice(-800));
  return result.stdout.trim();
}

function checkVersion(version: string): void {
  if (!parseStableTag(version) || !isSupportedVersion(version)) throw new Error("Unsupported Godot version");
}

/** Fetch exactly the selected stable tag, never a user-supplied branch/ref.
 * Publish once via rename so concurrent catalogue requests cannot see partial clones. */
export async function ensureSource(version: string): Promise<string> {
  checkVersion(version);
  const existing = inflight.get(version);
  if (existing) return existing;
  const task = (async () => {
    const dir = paths.sourceDir(version);
    const tag = `refs/tags/${version}^{commit}`;
    try {
      await fs.access(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs.mkdir(paths.sources, { recursive: true });
      const tmp = await fs.mkdtemp(path.join(paths.sources, ".fetch-"));
      try {
        await git(["init", "--quiet"], tmp);
        const ref = `refs/tags/${version}`;
        await git(["fetch", "--quiet", "--no-tags", "--depth", "1", "--", config.godotRepo, `${ref}:${ref}`], tmp);
        await git(["checkout", "--quiet", "--detach", tag], tmp);
        await fs.rename(tmp, dir);
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    }
    const [head, pinned] = await Promise.all([
      git(["rev-parse", "--verify", "HEAD"], dir),
      git(["rev-parse", "--verify", tag], dir),
    ]);
    if (head !== pinned) throw new Error("Cached Godot source does not match the pinned tag");
    return dir;
  })();
  inflight.set(version, task);
  try { return await task; } finally { inflight.delete(version); }
}

export async function discoverModuleNames(version: string): Promise<string[]> {
  const root = path.join(await ensureSource(version), "modules");
  const names: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-z0-9_]+$/.test(entry.name)) continue;
    try {
      const file = await fs.stat(path.join(root, entry.name, "config.py"));
      if (file.isFile()) names.push(entry.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return names.sort();
}

export async function createWorktree(version: string, jobId: string): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(jobId)) throw new Error("Invalid job id");
  const source = await ensureSource(version);
  const dest = paths.worktreeDir(jobId);
  await git(["worktree", "add", "--detach", "--", dest, `refs/tags/${version}^{commit}`], source);
  return dest;
}

export async function removeWorktree(version: string, jobId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(jobId)) throw new Error("Invalid job id");
  const dest = paths.worktreeDir(jobId);
  try {
    await git(["worktree", "remove", "--force", "--", dest], paths.sourceDir(version));
  } finally {
    await fs.rm(dest, { recursive: true, force: true });
  }
}

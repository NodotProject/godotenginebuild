import fs from "node:fs/promises";
import path from "node:path";
import { renderCustomPy, computeCacheKey, ALL_PLATFORMS, PLATFORM_ARCH, type CacheKeyInput, type Platform, type PlatformBuildSpec } from "@godotbuild/shared";
import { config } from "../config.js";
import { paths } from "../paths.js";
import { spawnStreaming } from "../util/proc.js";
import { createWorktree, removeWorktree } from "./sourceManager.js";
import { osxcrossSdk } from "./hostProbe.js";
import { publishBuild, type BuildMeta } from "./cacheStore.js";

// SCons and its toolchain only inherit an explicit administrator-defined subset
// of the server environment, not request data or arbitrary service credentials.
function buildEnv(cache: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "OSXCROSS_ROOT", "VULKAN_SDK_PATH", "SDKROOT", "DEVELOPER_DIR", "PKG_CONFIG_PATH", "PKG_CONFIG_LIBDIR", "LD_LIBRARY_PATH"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  env.SCONS_CACHE = cache; // Godot 4.3 uses the environment instead of cache_path.
  return env;
}

function sourceBinary(platform: Platform, target: string, arch: string, spec: PlatformBuildSpec): string {
  const double = spec.options.precision === "double" ? ".double" : "";
  const nothreads = spec.options.threads === "no" ? ".nothreads" : "";
  return `godot.${platform}.${target}${double}.${arch}${nothreads}${platform === "windows" ? ".exe" : ""}`;
}

async function ensureFile(file: string): Promise<void> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Missing expected output: ${path.basename(file)}`);
}

export async function buildBundle(jobId: string, key: string, manifest: CacheKeyInput, onLine: (line: string) => void): Promise<BuildMeta> {
  // The worker is a second trust boundary: it executes only fixed commands
  // against the server-created manifest, with no mutable request data.
  if (await computeCacheKey(manifest) !== key || manifest.target !== "template_release") {
    throw new Error("Invalid build manifest");
  }
  const offered = Object.keys(manifest.platforms);
  if (!offered.length || offered.some(p => !(ALL_PLATFORMS as string[]).includes(p)) ||
      offered.length !== config.buildPlatforms.length || config.buildPlatforms.some(p => !offered.includes(p))) {
    throw new Error("Build platform set has changed");
  }
  const tmp = paths.tmpDir(jobId);
  const cache = paths.sconsCacheDir(manifest.godotVersion);
  let worktree: string | undefined;
  let logFile: fs.FileHandle | undefined;
  const started = Date.now();
  // One deadline for the entire bundle, not a fresh hour per architecture.
  let partial = "";
  const emit = (chunk: string) => {
    partial += chunk;
    const lines = partial.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) onLine(line.replace(/\r$/, ""));
    if (partial.length > 16_384) { onLine(partial.slice(0, 16_384)); partial = ""; }
  };
  // Serialize disk writes through a single file handle after each command, so
  // very verbose compiler logs do not build up in memory for the whole build.
  const chunks: string[] = [];
  let writing = Promise.resolve();
  let writeError: unknown;
  const record = (chunk: string) => {
    emit(chunk);
    chunks.push(chunk);
    if (chunks.length === 1) {
      writing = writing.then(async () => {
        while (chunks.length) {
          const text = chunks.splice(0).join("");
          await logFile?.write(text);
        }
      }).catch(e => { writeError = e; chunks.length = 0; });
    }
  };
  const exec = async (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => {
    const left = config.buildTimeoutMs - (Date.now() - started);
    if (left <= 0) throw new Error("Build timed out.");
    record(`\n[Running ${command} ${args.filter(a => !a.startsWith("cache_path=")).join(" ")}]\n`);
    const code = await spawnStreaming(command, args, { cwd, env, timeoutMs: left, onData: record });
    await writing;
    if (writeError) throw writeError;
    if (code !== 0) throw new Error(`${command} failed (exit ${code}). See build log.`);
  };
  try {
    await fs.mkdir(tmp, { recursive: false });
    await fs.mkdir(cache, { recursive: true });
    const output = path.join(tmp, "bundle");
    await fs.mkdir(output);
    const logPath = path.join(tmp, "build.log");
    logFile = await fs.open(logPath, "w");
    record(`Building Godot ${manifest.godotVersion}\n`);
    worktree = await createWorktree(manifest.godotVersion, jobId);
    const source = worktree;
    const env = buildEnv(cache);
    const sc = await fs.readFile(path.join(source, "SConstruct"), "utf8");
    // Godot 4.4+ exposes cache_path/cache_limit; 4.3 reads SCONS_CACHE.
    const cacheArgs = /opts\.Add\(\s*["']cache_path["']/.test(sc)
      ? [`cache_path=${cache}`, `cache_limit=${config.sconsCacheLimitGiB}`]
      : [];
    for (const platform of config.buildPlatforms) {
      const spec = manifest.platforms[platform];
      if (!spec || spec.arch !== PLATFORM_ARCH[platform]) throw new Error("Invalid build architecture");
      // renderCustomPy allows only strict keys. The router has already checked
      // option values against the versioned allowlist. Reject control chars
      // defensively rather than emit them into Python source.
      if (Object.values(spec.options).some(value => !/^[a-z0-9_]+$/.test(value))) throw new Error("Invalid build value");
      await fs.writeFile(path.join(source, "custom.py"), renderCustomPy(spec.options));
      const extra: string[] = [];
      if (platform === "macos" && process.platform !== "darwin") {
        const sdk = await osxcrossSdk();
        if (!sdk) throw new Error("Missing osxcross SDK");
        extra.push(`osxcross_sdk=${sdk}`, "linkflags=-fuse-ld=lld");
        if (env.VULKAN_SDK_PATH) extra.push(`vulkan_sdk_path=${env.VULKAN_SDK_PATH}`);
      }
      const compile = async (arch: string) => {
        await exec("scons", [`-j${Math.max(1, config.jobsPerBuild)}`, `platform=${platform}`,
          `target=${manifest.target}`, `arch=${arch}`, ...cacheArgs, ...extra], source, env);
        const file = path.join(source, "bin", sourceBinary(platform, manifest.target, arch, spec));
        await ensureFile(file);
        return file;
      };
      if (platform === "macos") {
        const arm = await compile("arm64");
        const intel = await compile("x86_64");
        const appName = "macos_template.app";
        const app = path.join(tmp, appName);
        await fs.cp(path.join(source, "misc", "dist", appName), app, { recursive: true });
        const binDir = path.join(app, "Contents", "MacOS");
        await fs.mkdir(binDir, { recursive: true });
        const universal = path.join(binDir, "godot_macos_release.universal");
        await exec("lipo", ["-create", arm, intel, "-output", universal], source, env);
        await ensureFile(universal);
        await fs.chmod(universal, 0o755);
        // Sign the universal executable, not the template plist (Godot fills
        // dynamic placeholders in that plist during a project's export).
        await exec("rcodesign", ["sign", universal], source, env);
        await exec("zip", ["-q", "-r", path.join(output, "macos.zip"), appName], tmp, env);
      } else {
        const file = await compile(spec.arch);
        const name = platform === "windows" ? "windows_release_x86_64.exe" : "linux_release.x86_64";
        await fs.copyFile(file, path.join(output, name));
        await fs.chmod(path.join(output, name), 0o755);
      }
    }
    const artifact = path.join(tmp, "bundle.zip");
    await exec("zip", ["-q", "-r", artifact, "."], output, env);
    await writing;
    if (partial) onLine(partial);
    if (writeError) throw writeError;
    await logFile.close();
    logFile = undefined;
    return await publishBuild(key, manifest, artifact, logPath);
  } finally {
    await writing;
    await logFile?.close().catch(() => {});
    if (worktree) await removeWorktree(manifest.godotVersion, jobId).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

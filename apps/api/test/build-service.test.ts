import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";

async function availablePort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const addr = listener.address();
  assert.ok(addr && typeof addr !== "string");
  await new Promise<void>((resolve, reject) => listener.close(e => e ? reject(e) : resolve()));
  return addr.port;
}

async function executable(file: string, script: string): Promise<void> {
  await fs.writeFile(file, "#!/bin/sh\nset -eu\n" + script, { mode: 0o755 });
}

test("fresh API startup, bundle build, SSE replay, checksum, cache and restart", { timeout: 35_000, skip: process.platform !== "linux" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "godotbuild-api-"));
  const repo = path.join(root, "fixture");
  const bin = path.join(root, "bin");
  const data = path.join(root, "data");
  const cross = path.join(root, "cross");
  const crossBin = path.join(cross, "target", "bin");
  await fs.mkdir(path.join(repo, "modules", "gdscript"), { recursive: true });
  await fs.mkdir(path.join(repo, "misc", "dist", "macos_template.app", "Contents"), { recursive: true });
  await fs.mkdir(bin);
  await fs.mkdir(crossBin, { recursive: true });
  await fs.writeFile(path.join(repo, "modules", "gdscript", "config.py"), "# fixture module\n");
  await fs.writeFile(path.join(repo, "SConstruct"), '# opts.Add("cache_path" fixture\n');
  await fs.writeFile(path.join(repo, "misc", "dist", "macos_template.app", "Contents", "Info.plist"), "<plist/>\n");
  function git(args: string[]): void {
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  }
  git(["init", "-q"]);
  git(["config", "user.email", "fixture@example.invalid"]);
  git(["config", "user.name", "API fixture"]);
  git(["add", "."]);
  git(["commit", "-qm", "test fixture"]);
  git(["tag", "4.5-stable"]);
  git(["rm", "-r", "modules"]);
  git(["commit", "-qm", "broken source fixture"]);
  git(["tag", "4.4-stable"]);
  // Real Git, zip and SQLite, deterministic stand-in tools for expensive native
  // compilation/signing. No remote source or macOS/Windows SDK is downloaded.
  for (const command of ["pkg-config", "g++", "x86_64-w64-mingw32-g++", "rcodesign"]) {
    await executable(path.join(bin, command), "exit 0\n");
  }
  for (const arch of ["arm64", "x86_64"]) {
    await executable(path.join(crossBin, `${arch}-apple-darwin23.5-cc`), "exit 0\n");
  }
  await executable(path.join(bin, "lipo"), 'test "$1" = "-create" && test "$4" = "-output"\ncat "$2" "$3" > "$5"\n');
  await executable(path.join(bin, "scons"), [
    'platform= arch= target=',
    'for arg in "$@"; do case "$arg" in',
    '  platform=*) platform="${arg#platform=}";;',
    '  arch=*) arch="${arg#arch=}";;',
    '  target=*) target="${arg#target=}";;',
    'esac; done',
    'test "$target" = "template_release"',
    `grep -q 'disable_3d = "yes"' custom.py`,
    'test -n "$SCONS_CACHE"',
    'mkdir -p "$SCONS_CACHE" bin',
    'echo warm > "$SCONS_CACHE/fixture"',
    'suffix=; if [ "$platform" = windows ]; then suffix=.exe; fi',
    'printf "%s/%s" "$platform" "$arch" > "bin/godot.$platform.$target.$arch$suffix"',
    'echo "fixture build $platform $arch"',
    'sleep 0.1',
  ].join("\n"));
  const port = await availablePort();
  const base = `http://127.0.0.1:${port}/api`;
  let child: ReturnType<typeof spawn> | undefined;
  let transcript = "";
  async function start(): Promise<void> {
    child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { ...process.env, PORT: String(port), DATA_ROOT: data, GODOT_REPO: repo, WEB_DIST: path.join(root, "none"),
        BUILD_PLATFORMS: "linuxbsd,windows,macos", MIN_FREE_DISK_GIB: "0", JOBS_PER_BUILD: "1", RATE_LIMIT_BUILD_PER_DAY: "1",
        OSXCROSS_ROOT: cross, PATH: `${bin}:${process.env.PATH}`, BUILD_TIMEOUT_MS: "10000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", chunk => { transcript += chunk.toString(); });
    child.stderr?.on("data", chunk => { transcript += chunk.toString(); });
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) assert.fail("API startup failed:\n" + transcript);
      try { if ((await fetch(base + "/health")).ok) return; } catch { /* starting */ }
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    assert.fail("API failed to start:\n" + transcript);
  }
  async function stop(): Promise<void> {
    if (!child || child.exitCode !== null) return;
    const c = child;
    await new Promise<void>(resolve => {
      c.once("exit", () => { clearTimeout(force); resolve(); });
      const force = setTimeout(() => c.kill("SIGKILL"), 3000);
      c.kill("SIGTERM");
    });
  }
  const input = { version: "4.5-stable", options: { disable_3d: true } };
  const post = (url: string, body: unknown) => fetch(base + url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    await start();
    const ready = await fetch(base + "/ready");
    assert.equal(ready.status, 200);
    const catalogRes = await fetch(base + "/catalog?version=4.5-stable");
    assert.equal(catalogRes.status, 200, transcript);
    const catalog = await catalogRes.json();
    assert.ok(catalog.modules.some((o: { key: string }) => o.key === "module_gdscript_enabled"));
    assert.equal((await post("/builds/check", { ...input, options: { ccflags: "unsafe" } })).status, 400);
    // A broken source/catalog must fail gracefully rather than causing an
    // unhandled rejection in an Express 4 async route.
    const versions = await (await fetch(base + "/versions")).json();
    assert.ok(versions.versions.some((v: { version: string }) => v.version === "4.4-stable"));
    assert.equal((await post("/builds/check", { ...input, version: "4.4-stable" })).status, 500);
    assert.equal((await fetch(base + "/health")).status, 200);
    const { result } = await (await post("/builds/check", input)).json();
    assert.equal(result.cached, false);
    const requests = await Promise.all(Array.from({ length: 4 }, async () => {
      const response = await post("/builds", input);
      assert.equal(response.status, 200);
      return (await response.json()).job;
    }));
    const job = requests.find(item => item.status === "queued");
    assert.ok(job, JSON.stringify(requests));
    assert.equal(job.cacheKey, result.cacheKey);
    for (const item of requests) assert.equal(item.jobId, job.jobId);
    assert.equal((await post("/builds", { ...input, options: {} })).status, 429);
    const events = await fetch(base + `/builds/${job.jobId}/events`, { signal: AbortSignal.timeout(15_000) });
    const stream = await events.text();
    assert.match(stream, /fixture build linuxbsd x86_64/);
    assert.match(stream, /fixture build windows x86_64/);
    assert.match(stream, /fixture build macos arm64/);
    assert.match(stream, /fixture build macos x86_64/);
    assert.match(stream, /event: done/);
    const finished = await (await fetch(base + `/builds/${job.jobId}`)).json();
    assert.equal(finished.status, "success", JSON.stringify(finished) + "\n" + transcript);
    const dl = await fetch(base + finished.downloadUrl.replace(/^\/api/, ""));
    assert.equal(dl.status, 200);
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert.equal(dl.headers.get("x-checksum-sha256"), finished.sha256);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), finished.sha256);
    const zip = path.join(root, "download.zip");
    await fs.writeFile(zip, bytes);
    const list = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" });
    for (const name of ["linux_release.x86_64", "windows_release_x86_64.exe", "macos.zip"]) assert.ok(list.includes(name));
    const { job: cached } = await (await post("/builds", input)).json();
    assert.equal(cached.cached, true);
    await stop();
    await start();
    const persisted = await (await fetch(base + `/builds/${job.jobId}`)).json();
    assert.equal(persisted.status, "success");
    assert.equal(persisted.sha256, finished.sha256);
    const replay = await (await fetch(base + `/builds/${job.jobId}/events`)).text();
    assert.match(replay, /fixture build macos/);
    assert.match(replay, /event: done/);
  } finally {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

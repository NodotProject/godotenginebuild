import fs from "node:fs/promises";
import path from "node:path";
import { PLATFORM_ARCH, PLATFORM_LABELS, type Platform, type PlatformDef } from "@godotbuild/shared";
import { config } from "../config.js";
import { commandExists, run } from "../util/proc.js";

/** Only administrator-supplied toolchain paths are used. Prefer the SDK suffix
 * shared by both osxcross compilers; the Godot default darwin16 is often wrong. */
export async function osxcrossSdk(): Promise<string | undefined> {
  const root = process.env.OSXCROSS_ROOT;
  if (!root) return undefined;
  try {
    const bin = path.join(root, "target", "bin");
    const names = await fs.readdir(bin);
    const suffixes = names.map(name => /^arm64-apple-(darwin[0-9.]+)-cc$/.exec(name)?.[1])
      .filter((name): name is string => !!name)
      .filter(name => names.includes(`x86_64-apple-${name}-cc`));
    return suffixes.sort((a,b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  } catch { return undefined; }
}

async function probe(platform: Platform): Promise<PlatformDef> {
  const missing: string[] = [];
  const commands = ["git", "python3", "scons", "zip"];
  if (platform === "linuxbsd") {
    commands.push("g++", "pkg-config");
    if (process.platform !== "linux") missing.push("Linux host");
    try {
      const result = await run("pkg-config", ["--exists", "x11", "xcursor", "xinerama", "xrandr", "xi", "alsa", "libpulse", "libudev", "gl", "wayland-client", "xkbcommon"]);
      if (result.code !== 0) missing.push("Linux development libraries");
    } catch { missing.push("Linux development libraries"); }
  } else if (platform === "windows") {
    commands.push("x86_64-w64-mingw32-g++");
  } else {
    commands.push("lipo", "rcodesign");
    if (process.platform === "darwin") commands.push("clang++");
    else if (!await osxcrossSdk()) missing.push("osxcross (both architectures with Apple SDK)");
  }
  for (const cmd of commands) if (!await commandExists(cmd)) missing.push(cmd);
  return {
    platform,
    label: PLATFORM_LABELS[platform],
    arch: PLATFORM_ARCH[platform],
    available: missing.length === 0,
    ...(missing.length ? { unavailableReason: `Missing ${missing.join(", ")}` } : {}),
  };
}

// A single startup probe is cheap compared with repeating pkg-config and which
// for every check request. Coalesce concurrent calls.
let probes: Promise<PlatformDef[]> | undefined;
export function getPlatformDefs(): Promise<PlatformDef[]> {
  probes ??= Promise.all(config.buildPlatforms.map(probe));
  return probes;
}
export async function isPlatformAvailable(platform: Platform): Promise<boolean> {
  return (await getPlatformDefs()).some(p => p.platform === platform && p.available);
}

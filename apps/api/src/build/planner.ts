import fs from "node:fs/promises";
import { buildCacheKeyInput, computeCacheKey, DEFAULT_TARGET, type BuildCheckResult, type CacheKeyInput, type OptionSelection } from "@godotbuild/shared";
import { getCatalog } from "../catalog/catalogService.js";
import { config, DEFAULT_COLD_ESTIMATE_MS, WARM_ESTIMATE_MS } from "../config.js";
import { paths } from "../paths.js";
import { downloadUrl, readMeta, type BuildMeta } from "./cacheStore.js";

interface BuildPlan { cacheKey: string; manifest: CacheKeyInput; cached: boolean; meta: BuildMeta | null; warmCache: boolean; }

export async function planBundle(version: string, options: OptionSelection): Promise<BuildPlan> {
  const catalog = await getCatalog(version);
  const manifest = buildCacheKeyInput({ version, options, catalog, target: DEFAULT_TARGET, platforms: config.buildPlatforms });
  const cacheKey = await computeCacheKey(manifest);
  const meta = readMeta(cacheKey);
  let warmCache = false;
  try { warmCache = (await fs.readdir(paths.sconsCacheDir(version))).length > 0; } catch { /* cold build */ }
  return { cacheKey, manifest, cached: meta !== null, meta, warmCache };
}

export function toCheckResult(plan: BuildPlan, _version: string): BuildCheckResult {
  return {
    cacheKey: plan.cacheKey, cached: plan.cached,
    estimateMs: plan.cached ? 0 : plan.warmCache ? WARM_ESTIMATE_MS : DEFAULT_COLD_ESTIMATE_MS,
    warmCache: plan.warmCache,
    ...(plan.meta ? { downloadUrl: downloadUrl(plan.cacheKey), sha256: plan.meta.sha256, sizeBytes: plan.meta.sizeBytes } : {}),
  };
}

import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { CacheKeyInput, JobStatus } from "@godotbuild/shared";
import { paths } from "../paths.js";
import { log } from "../log.js";
import { addLive, appendLog, updateStatus, finishLive } from "./logHub.js";
import { buildBundle } from "./worker.js";
import { downloadUrl } from "./cacheStore.js";

interface JobRecord { jobId: string; cacheKey: string; status: JobStatus; error?: string; }
interface JobRow { job_id: string; cache_key: string; status: JobStatus; error: string | null; }
let db: Database.Database | undefined;
let shuttingDown = false;
function database(): Database.Database {
  if (!db) throw new Error("Build queue not initialized");
  return db;
}

export function initQueue(): void {
  if (db) return;
  shuttingDown = false;
  db = new Database(paths.queueDb());
  db.pragma("journal_mode = WAL");
  // Keep the table separate from any unrecoverable prior deployment schema.
  db.exec(`
    CREATE TABLE IF NOT EXISTS build_jobs (
      job_id TEXT PRIMARY KEY, cache_key TEXT NOT NULL, status TEXT NOT NULL,
      error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS build_jobs_cache_status ON build_jobs(cache_key, status);
  `);
  db.prepare("UPDATE build_jobs SET status='failed', error=?, updated_at=? WHERE status IN ('queued','building')")
    .run("Server restarted before build finished.", Date.now());
}

function fromRow(row: JobRow | undefined): JobRecord | undefined {
  return row ? { jobId: row.job_id, cacheKey: row.cache_key, status: row.status, ...(row.error ? { error: row.error } : {}) } : undefined;
}
export function getJobInfo(jobId: string): JobRecord | undefined {
  return fromRow(database().prepare("SELECT * FROM build_jobs WHERE job_id=?").get(jobId) as JobRow | undefined);
}
export function getActiveJob(cacheKey: string): JobRecord | undefined {
  return fromRow(database().prepare("SELECT * FROM build_jobs WHERE cache_key=? AND status IN ('queued','building') LIMIT 1").get(cacheKey) as JobRow | undefined);
}
export function hasActiveBuild(): boolean {
  return !!database().prepare("SELECT 1 FROM build_jobs WHERE status IN ('queued','building') LIMIT 1").get();
}
export function queueStats(): Record<JobStatus, number> {
  const counts = { queued: 0, building: 0, success: 0, failed: 0, canceled: 0 };
  for (const row of database().prepare("SELECT status, COUNT(*) AS count FROM build_jobs GROUP BY status").all() as { status: JobStatus; count: number }[]) {
    if (Object.hasOwn(counts, row.status)) counts[row.status] = row.count;
  }
  return counts;
}
function setStatus(jobId: string, status: JobStatus, error?: string): void {
  if (!db) return;
  db.prepare("UPDATE build_jobs SET status=?, error=?, updated_at=? WHERE job_id=?")
    .run(status, error ?? null, Date.now(), jobId);
}
async function execute(jobId: string, cacheKey: string, manifest: CacheKeyInput): Promise<void> {
  if (shuttingDown) return;
  setStatus(jobId, "building");
  updateStatus(jobId, "building");
  try {
    const meta = await buildBundle(jobId, cacheKey, manifest, line => appendLog(jobId, line));
    if (shuttingDown) return;
    setStatus(jobId, "success");
    finishLive(jobId, { status: "success", cacheKey, downloadUrl: downloadUrl(cacheKey), sha256: meta.sha256, sizeBytes: meta.sizeBytes });
  } catch (error) {
    log.error("Build failed", jobId, error);
    if (shuttingDown) return;
    const message = error instanceof Error ? error.message : "Build failed";
    setStatus(jobId, "failed", message);
    finishLive(jobId, { status: "failed", cacheKey, error: message });
  }
}

export function submitJob(cacheKey: string, manifest: CacheKeyInput): { jobId: string; status: JobStatus } {
  if (shuttingDown) throw new Error("Build queue is shutting down");
  if (!/^[a-f0-9]{64}$/.test(cacheKey)) throw new Error("Invalid cache key");
  // The current public API promises one whole bundle at a time rather than
  // silently queueing different configurations; dedupe identical submissions.
  const existing = getActiveJob(cacheKey);
  if (existing) return existing;
  if (hasActiveBuild()) throw new Error("Build server is busy");
  const jobId = randomUUID();
  const now = Date.now();
  database().prepare("INSERT INTO build_jobs(job_id,cache_key,status,created_at,updated_at) VALUES(?,?,'queued',?,?)")
    .run(jobId, cacheKey, now, now);
  addLive(jobId);
  setImmediate(() => void execute(jobId, cacheKey, manifest));
  return { jobId, status: "queued" };
}
export function shutdownQueue(): void {
  shuttingDown = true;
  if (!db) return;
  db.prepare("UPDATE build_jobs SET status='failed', error=?, updated_at=? WHERE status IN ('queued','building')")
    .run("Server shut down before build finished.", Date.now());
  db.close();
  db = undefined;
}

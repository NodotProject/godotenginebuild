import type { JobStatus, SseDoneEvent } from "@godotbuild/shared";
import { config } from "../config.js";

export interface SseSink {
  send(event: string, data: unknown, id?: number): void;
  close(): void;
}
interface LiveJob {
  status: JobStatus;
  logs: { seq: number; line: string }[];
  nextSeq: number;
  sinks: Set<SseSink>;
  done?: SseDoneEvent;
}
const live = new Map<string, LiveJob>();
const RETAIN_COMPLETED = 50;
export function getLive(jobId: string): LiveJob | undefined { return live.get(jobId); }
export function addLive(jobId: string): void {
  live.set(jobId, { status: "queued", logs: [], nextSeq: 0, sinks: new Set() });
}
function send(job: LiveJob, event: string, data: unknown, id?: number): void {
  for (const sink of job.sinks) {
    try { sink.send(event, data, id); } catch { job.sinks.delete(sink); }
  }
}
export function updateStatus(jobId: string, status: JobStatus): void {
  const job = live.get(jobId); if (!job) return;
  job.status = status;
  send(job, "status", { status });
}
export function appendLog(jobId: string, line: string): void {
  const job = live.get(jobId); if (!job) return;
  const seq = job.nextSeq++;
  job.logs.push({ seq, line });
  const excess = job.logs.length - Math.max(1, config.logBufferLines);
  if (excess > 0) job.logs.splice(0, excess);
  send(job, "log", { line }, seq);
}
export function finishLive(jobId: string, done: SseDoneEvent): void {
  const job = live.get(jobId); if (!job) return;
  job.done = done;
  job.status = done.status;
  send(job, "status", { status: job.status });
  send(job, "done", done);
  for (const sink of job.sinks) { try { sink.close(); } catch { /* disconnected */ } }
  job.sinks.clear();
  const completed = [...live].filter(([, j]) => j.done);
  for (const [id] of completed.slice(0, -RETAIN_COMPLETED)) live.delete(id);
}
export function subscribe(jobId: string, sink: SseSink, lastSeq: number | null): (() => void) | undefined {
  const job = live.get(jobId); if (!job) return undefined;
  sink.send("status", { status: job.status });
  for (const event of job.logs) {
    if (lastSeq === null || event.seq > lastSeq) sink.send("log", { line: event.line }, event.seq);
  }
  if (job.done) { sink.send("done", job.done); sink.close(); return undefined; }
  job.sinks.add(sink);
  return () => { job.sinks.delete(sink); };
}

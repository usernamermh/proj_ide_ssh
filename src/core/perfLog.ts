import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const PERF_LOG_PATH = process.env.REMOTE_IDE_PERF_LOG_PATH ?? join(process.cwd(), ".local", "perf-trace.log");

export function getPerfLogPath(): string {
  return PERF_LOG_PATH;
}

export function perfLog(event: string, payload: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(PERF_LOG_PATH), { recursive: true });
    appendFileSync(
      PERF_LOG_PATH,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        event,
        ...payload,
      })}\n`,
      "utf8",
    );
  } catch {
    // Perf logging must never break the request path.
  }
}

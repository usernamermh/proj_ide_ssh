import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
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

// 获取当前时间戳
export function getCurrentTimestamp(): string {
  return new Date().toISOString();
}

// 格式化性能日志条目
export function formatPerfLogEntry(event: string, payload: Record<string, unknown>): string {
  return JSON.stringify({
    ts: getCurrentTimestamp(),
    event,
    ...payload,
  });
}

// 读取性能日志（返回数组）
export function readPerfLogEntries(
  logPath = PERF_LOG_PATH,
  limit?: number,
): Array<{ ts: string; event: string; [key: string]: unknown }> {
  try {
    if (!existsSync(logPath)) {
      return [];
    }
    const content = readFileSync(logPath, "utf8");
    const lines = content.split("\n").filter((line) => line.trim());
    const entries = lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry): entry is { ts: string; event: string; [key: string]: unknown } => entry !== null);

    if (limit !== undefined && limit > 0) {
      return entries.slice(-limit);
    }
    return entries;
  } catch {
    return [];
  }
}

// 清除性能日志
export function clearPerfLog(logPath = PERF_LOG_PATH): void {
  try {
    if (existsSync(logPath)) {
      writeFileSync(logPath, "", "utf8");
    }
  } catch {
    // ignore
  }
}

// 获取最近的性能日志条目
export function getRecentPerfLog(limit = 100): Array<{ ts: string; event: string; [key: string]: unknown }> {
  return readPerfLogEntries(PERF_LOG_PATH, limit);
}

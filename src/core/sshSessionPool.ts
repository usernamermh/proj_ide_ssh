import { Client } from "ssh2";
import { EnvironmentRecord } from "./types";
import { perfLog } from "./perfLog";

interface SshSession {
  conn: Client;
  idleTimer?: NodeJS.Timeout;
  createdAt: number;
  lastUsedAt: number;
  refCount: number;
}

interface SshExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  elapsedMs: number;
}

interface SshSessionOptions {
  idleTimeoutMs?: number;
  keepaliveCountMax?: number;
  keepaliveInterval?: number;
  logLabel?: string;
  readyTimeoutMs?: number;
}

export interface SshLease {
  cacheKey: string;
  conn: Client;
}

const DEFAULT_READY_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SSH_READY_TIMEOUT_MS ?? "15000", 10);
const DEFAULT_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SSH_IDLE_TIMEOUT_MS ?? "60000", 10);
const DEFAULT_KEEPALIVE_INTERVAL_MS = Number.parseInt(process.env.REMOTE_IDE_SSH_KEEPALIVE_INTERVAL_MS ?? "5000", 10);
const DEFAULT_KEEPALIVE_COUNT_MAX = Number.parseInt(process.env.REMOTE_IDE_SSH_KEEPALIVE_COUNT_MAX ?? "3", 10);

const sshSessionCache = new Map<string, Promise<SshSession>>();

export function environmentCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

function buildOptions(options?: SshSessionOptions): Required<SshSessionOptions> {
  return {
    idleTimeoutMs: options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    keepaliveCountMax: options?.keepaliveCountMax ?? DEFAULT_KEEPALIVE_COUNT_MAX,
    keepaliveInterval: options?.keepaliveInterval ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
    logLabel: options?.logLabel ?? "ssh",
    readyTimeoutMs: options?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
  };
}

function logPayload(
  environment: EnvironmentRecord,
  cacheKey: string,
  options: Required<SshSessionOptions>,
): Record<string, unknown> {
  return {
    cacheKey,
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    hostName: environment.hostName,
    port: environment.port,
    user: environment.user,
    logLabel: options.logLabel,
  };
}

export function trimLogText(value: string, limit = 4000): string {
  return value.length > limit ? value.slice(-limit) : value;
}

function disposeSession(
  environment: EnvironmentRecord,
  cacheKey: string,
  session: SshSession,
  options: Required<SshSessionOptions>,
): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  sshSessionCache.delete(cacheKey);
  perfLog("ssh.session.dispose", {
    ...logPayload(environment, cacheKey, options),
    idleTimeoutMs: options.idleTimeoutMs,
    lifetimeMs: Date.now() - session.createdAt,
  });
  session.conn.end();
}

function scheduleDisposal(
  environment: EnvironmentRecord,
  cacheKey: string,
  session: SshSession,
  options: Required<SshSessionOptions>,
): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  perfLog("ssh.session.idleScheduled", {
    ...logPayload(environment, cacheKey, options),
    ageMs: Date.now() - session.createdAt,
    idleTimeoutMs: options.idleTimeoutMs,
  });
  session.idleTimer = setTimeout(() => {
    disposeSession(environment, cacheKey, session, options);
  }, options.idleTimeoutMs);
  session.idleTimer.unref?.();
}

async function connectSession(environment: EnvironmentRecord, options?: SshSessionOptions): Promise<SshSession> {
  const resolved = buildOptions(options);
  const cacheKey = environmentCacheKey(environment);
  perfLog("ssh.session.requested", {
    ...logPayload(environment, cacheKey, resolved),
    cacheHas: sshSessionCache.has(cacheKey),
    cacheSize: sshSessionCache.size,
    readyTimeoutMs: resolved.readyTimeoutMs,
  });
  const cached = sshSessionCache.get(cacheKey);
  if (cached) {
    const session = await cached;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    const idleForMs = Date.now() - session.lastUsedAt;
    session.lastUsedAt = Date.now();
    perfLog("ssh.session.reuse", {
      ...logPayload(environment, cacheKey, resolved),
      ageMs: Date.now() - session.createdAt,
      idleForMs,
    });
    return session;
  }

  perfLog("ssh.session.miss", {
    ...logPayload(environment, cacheKey, resolved),
    readyTimeoutMs: resolved.readyTimeoutMs,
  });

  const pending = new Promise<SshSession>((resolve, reject) => {
    const startedAt = Date.now();
    const conn = new Client();
    perfLog("ssh.session.connect.start", {
      ...logPayload(environment, cacheKey, resolved),
      readyTimeoutMs: resolved.readyTimeoutMs,
      keepaliveIntervalMs: resolved.keepaliveInterval,
      keepaliveCountMax: resolved.keepaliveCountMax,
    });
    conn
      .on("ready", () => {
        const session: SshSession = {
          conn,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          refCount: 0,
        };
        perfLog("ssh.session.ready", {
          ...logPayload(environment, cacheKey, resolved),
          elapsedMs: Date.now() - startedAt,
        });
        conn.on("close", (hadError?: boolean) => {
          sshSessionCache.delete(cacheKey);
          perfLog("ssh.session.closed", {
            ...logPayload(environment, cacheKey, resolved),
            ageMs: Date.now() - session.createdAt,
            hadError: Boolean(hadError),
          });
        });
        resolve(session);
      })
      .on("error", (error: Error) => {
        sshSessionCache.delete(cacheKey);
        perfLog("ssh.session.error", {
          ...logPayload(environment, cacheKey, resolved),
          elapsedMs: Date.now() - startedAt,
          message: error.message,
        });
        reject(error);
      })
      .connect({
        host: environment.hostName,
        port: environment.port,
        username: environment.user,
        password: environment.importedPassword || undefined,
        readyTimeout: resolved.readyTimeoutMs,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: resolved.keepaliveInterval,
        keepaliveCountMax: resolved.keepaliveCountMax,
      });
  });

  sshSessionCache.set(cacheKey, pending);
  return pending;
}

export async function withSshConnection<T>(
  environment: EnvironmentRecord,
  runner: (conn: Client) => Promise<T>,
  options?: SshSessionOptions,
): Promise<T> {
  const lease = await acquireSshLease(environment, options);
  try {
    return await runner(lease.conn);
  } finally {
    await releaseSshLease(environment, lease, options);
  }
}

export async function acquireSshLease(environment: EnvironmentRecord, options?: SshSessionOptions): Promise<SshLease> {
  const resolved = buildOptions(options);
  const cacheKey = environmentCacheKey(environment);
  const hadCachedSession = sshSessionCache.has(cacheKey);
  perfLog("ssh.connection.checkout", {
    ...logPayload(environment, cacheKey, resolved),
    cacheSize: sshSessionCache.size,
    hadCachedSession,
  });
  const session = await connectSession(environment, resolved);
  session.refCount += 1;
  session.lastUsedAt = Date.now();
  perfLog("ssh.connection.acquired", {
    ...logPayload(environment, cacheKey, resolved),
    ageMs: Date.now() - session.createdAt,
    refCount: session.refCount,
    reused: hadCachedSession,
  });
  return {
    cacheKey,
    conn: session.conn,
  };
}

export async function releaseSshLease(
  environment: EnvironmentRecord,
  lease: SshLease,
  options?: SshSessionOptions,
): Promise<void> {
  const resolved = buildOptions(options);
  const session = await sshSessionCache.get(lease.cacheKey);
  if (session?.conn === lease.conn) {
    session.lastUsedAt = Date.now();
    session.refCount = Math.max(0, session.refCount - 1);
    perfLog("ssh.connection.return", {
      ...logPayload(environment, lease.cacheKey, resolved),
      ageMs: Date.now() - session.createdAt,
      refCount: session.refCount,
      reused: true,
    });
    if (session.refCount === 0) {
      scheduleDisposal(environment, lease.cacheKey, session, resolved);
    }
    return;
  }
  perfLog("ssh.connection.return", {
    ...logPayload(environment, lease.cacheKey, resolved),
    reason: "session mismatch",
    reused: false,
  });
  lease.conn.end();
}

export function execSshCommand(
  environment: EnvironmentRecord,
  command: string,
  options?: SshSessionOptions & { mode?: string },
): Promise<SshExecResult> {
  const resolved = buildOptions(options);
  const mode = options?.mode ?? "exec";
  const cacheKey = environmentCacheKey(environment);
  return withSshConnection(
    environment,
    (conn) =>
      new Promise((resolve, reject) => {
        const startedAt = Date.now();
        perfLog("ssh.exec.start", {
          ...logPayload(environment, cacheKey, resolved),
          command,
          mode,
        });
        conn.exec(command, (error, stream) => {
          if (error || !stream) {
            perfLog("ssh.exec.error", {
              ...logPayload(environment, cacheKey, resolved),
              command,
              elapsedMs: Date.now() - startedAt,
              message: error?.message ?? "failed to exec ssh command",
              mode,
            });
            reject(error ?? new Error("failed to exec ssh command"));
            return;
          }
          let stdout = "";
          let stderr = "";
          stream.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          stream.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          stream.on("close", (code?: number, signal?: string) => {
            const result: SshExecResult = {
              stdout,
              stderr,
              code: typeof code === "number" ? code : null,
              signal: signal ?? null,
              elapsedMs: Date.now() - startedAt,
            };
            perfLog("ssh.exec.close", {
              ...logPayload(environment, cacheKey, resolved),
              code: result.code,
              command,
              elapsedMs: result.elapsedMs,
              mode,
              signal: result.signal,
              stderrTail: trimLogText(stderr),
              stdoutTail: trimLogText(stdout),
            });
            resolve(result);
          });
        });
      }),
    resolved,
  );
}

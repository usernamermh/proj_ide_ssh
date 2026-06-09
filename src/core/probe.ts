import { Socket } from "node:net";
import { Client, ClientChannel } from "ssh2";
import { EnvironmentProbeResult, EnvironmentRecord, SshProbeResult, TcpProbeResult } from "./types";

const PROBE_CACHE_TTL_MS = Number.parseInt(process.env.REMOTE_IDE_PROBE_CACHE_TTL_MS ?? "10000", 10);
const probeCache = new Map<string, { expiresAt: number; value: Promise<EnvironmentProbeResult> }>();

function probeCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

export function tcpProbe(host: string, port: number, timeoutMs = 5000): Promise<TcpProbeResult> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;

    const finish = (result: TcpProbeResult) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(result);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ ok: true, message: "tcp connect succeeded" }));
    socket.once("timeout", () => finish({ ok: false, message: "connection timed out" }));
    socket.once("error", (error: Error) => finish({ ok: false, message: error.message }));
    socket.connect(port, host);
  });
}

export function sshProbe(
  environment: EnvironmentRecord,
  timeoutMs = 8000,
): Promise<SshProbeResult> {
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;

    const finish = (result: SshProbeResult) => {
      if (!settled) {
        settled = true;
        conn.end();
        resolve(result);
      }
    };

    conn
      .on("ready", () => {
        conn.exec("pwd", (error: Error | undefined, stream: ClientChannel) => {
          if (error) {
            finish({ ok: false, message: error.message });
            return;
          }

          let stdout = "";
          let stderr = "";

          stream.on("close", () => {
            finish({
              ok: true,
              message: "ssh login succeeded",
              pwd: stdout.trim(),
              stderr: stderr.trim(),
            });
          });
          stream.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          stream.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
        });
      })
      .on("error", (error: Error) => {
        finish({ ok: false, message: error.message });
      })
      .connect({
        host: environment.hostName,
        port: environment.port,
        username: environment.user,
        password: environment.importedPassword || undefined,
        readyTimeout: timeoutMs,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: 1000,
      });
  });
}

export async function probeEnvironment(
  environment: EnvironmentRecord,
): Promise<EnvironmentProbeResult> {
  const cacheKey = probeCacheKey(environment);
  const now = Date.now();
  const cached = probeCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const pending = (async () => {
    const tcp = await tcpProbe(environment.hostName, environment.port);
    const result: EnvironmentProbeResult = {
      hostAlias: environment.hostAlias,
      hostName: environment.hostName,
      port: environment.port,
      user: environment.user,
      startDir: environment.defaultWorkspacePath,
      proxyJump: environment.proxyJump,
      tcp,
    };

    if (tcp.ok) {
      result.ssh = await sshProbe(environment);
    }

    return result;
  })();
  probeCache.set(cacheKey, {
    expiresAt: now + PROBE_CACHE_TTL_MS,
    value: pending,
  });
  try {
    return await pending;
  } catch (error) {
    probeCache.delete(cacheKey);
    throw error;
  }
}

// 清除指定环境的探针缓存
export function invalidateProbeCache(environment: EnvironmentRecord): boolean {
  const cacheKey = probeCacheKey(environment);
  return probeCache.delete(cacheKey);
}

// 清除所有探针缓存
export function clearProbeCache(): void {
  probeCache.clear();
}

// 获取探针缓存状态
export function getProbeCacheStatus(): { size: number; keys: string[] } {
  return {
    size: probeCache.size,
    keys: [...probeCache.keys()],
  };
}

// 获取 TCP 探针（不经过缓存）
export function directTcpProbe(host: string, port: number, timeoutMs = 5000): Promise<TcpProbeResult> {
  return tcpProbe(host, port, timeoutMs);
}

// 获取 SSH 探针（不经过缓存）
export function directSshProbe(environment: EnvironmentRecord, timeoutMs = 8000): Promise<SshProbeResult> {
  return sshProbe(environment, timeoutMs);
}

// 强制重新探测环境（清除缓存后探测）
export async function probeEnvironmentForce(environment: EnvironmentRecord): Promise<EnvironmentProbeResult> {
  invalidateProbeCache(environment);
  return probeEnvironment(environment);
}

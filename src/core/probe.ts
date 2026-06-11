import { Socket } from "node:net";
import { perfLog } from "./perfLog";
import { execSshCommand } from "./sshSessionPool";
import { EnvironmentProbeResult, EnvironmentRecord, SshProbeResult, TcpProbeResult } from "./types";

const PROBE_CACHE_TTL_MS = Number.parseInt(process.env.REMOTE_IDE_PROBE_CACHE_TTL_MS ?? "10000", 10);
const SSH_PROBE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SSH_PROBE_TIMEOUT_MS ?? "15000", 10);
const SSH_PROBE_RETRY_COUNT = Number.parseInt(process.env.REMOTE_IDE_SSH_PROBE_RETRY_COUNT ?? "1", 10);
const probeCache = new Map<string, { expiresAt: number; value: Promise<EnvironmentProbeResult> }>();

function probeCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

export function tcpProbe(host: string, port: number, timeoutMs = 5000): Promise<TcpProbeResult> {
  return new Promise((resolve) => {
    const socket = new Socket();
    const startedAt = Date.now();
    let settled = false;

    const finish = (result: TcpProbeResult) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        perfLog("probe.tcp.result", {
          elapsedMs: Date.now() - startedAt,
          host,
          message: result.message,
          ok: result.ok,
          port,
        });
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

function shouldRetrySshProbe(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes("timed out while waiting for handshake");
}

async function sshProbeAttempt(
  environment: EnvironmentRecord,
  timeoutMs: number,
  attempt: number,
): Promise<SshProbeResult> {
  perfLog("probe.ssh.attempt", {
    attempt,
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    hostName: environment.hostName,
    port: environment.port,
    timeoutMs,
    user: environment.user,
  });
  try {
    const result = await execSshCommand(environment, "pwd", {
      idleTimeoutMs: 60000,
      keepaliveInterval: 5000,
      logLabel: "shared-shell",
      mode: "probe",
      readyTimeoutMs: timeoutMs,
    });
    const stderr = result.stderr.trim();
    const response: SshProbeResult = {
      ok: !stderr,
      message: stderr || "ssh login succeeded",
      pwd: result.stdout.trim(),
      stderr,
    };
    perfLog("probe.ssh.result", {
      attempt,
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      message: response.message,
      ok: response.ok,
      pwd: response.pwd || "",
    });
    return response;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    perfLog("probe.ssh.result", {
      attempt,
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      message,
      ok: false,
    });
    return {
      ok: false,
      message,
    };
  }
}

export async function sshProbe(environment: EnvironmentRecord, timeoutMs = SSH_PROBE_TIMEOUT_MS): Promise<SshProbeResult> {
  perfLog("probe.ssh.requested", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    hostName: environment.hostName,
    port: environment.port,
    retryCount: SSH_PROBE_RETRY_COUNT,
    timeoutMs,
    user: environment.user,
  });

  let lastResult: SshProbeResult | null = null;
  const totalAttempts = Math.max(1, SSH_PROBE_RETRY_COUNT + 1);
  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    const result = await sshProbeAttempt(environment, timeoutMs, attempt);
    lastResult = result;
    if (result.ok) {
      return result;
    }
    if (attempt < totalAttempts && shouldRetrySshProbe(result.message)) {
      perfLog("probe.ssh.retry", {
        attempt,
        environmentId: environment.id,
        hostAlias: environment.hostAlias,
        message: result.message,
        nextAttempt: attempt + 1,
      });
      continue;
    }
    break;
  }

  return (
    lastResult ?? {
      ok: false,
      message: "ssh probe failed",
    }
  );
}

export async function probeEnvironment(environment: EnvironmentRecord): Promise<EnvironmentProbeResult> {
  const cacheKey = probeCacheKey(environment);
  const now = Date.now();
  const cached = probeCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const pending = (async () => {
    perfLog("probe.environment.requested", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      hostName: environment.hostName,
      port: environment.port,
      user: environment.user,
    });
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

    perfLog("probe.environment.result", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      sshMessage: result.ssh?.message ?? "",
      sshOk: result.ssh?.ok ?? null,
      tcpMessage: result.tcp.message,
      tcpOk: result.tcp.ok,
    });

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

export function invalidateProbeCache(environment: EnvironmentRecord): boolean {
  const cacheKey = probeCacheKey(environment);
  return probeCache.delete(cacheKey);
}

export function clearProbeCache(): void {
  probeCache.clear();
}

export function getProbeCacheStatus(): { size: number; keys: string[] } {
  return {
    size: probeCache.size,
    keys: [...probeCache.keys()],
  };
}

export function directTcpProbe(host: string, port: number, timeoutMs = 5000): Promise<TcpProbeResult> {
  return tcpProbe(host, port, timeoutMs);
}

export function directSshProbe(environment: EnvironmentRecord, timeoutMs = 8000): Promise<SshProbeResult> {
  return sshProbe(environment, timeoutMs);
}

export async function probeEnvironmentForce(environment: EnvironmentRecord): Promise<EnvironmentProbeResult> {
  invalidateProbeCache(environment);
  return probeEnvironment(environment);
}

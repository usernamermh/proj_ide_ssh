import { Client } from "ssh2";
import { EnvironmentRecord } from "./types";
import { perfLog } from "./perfLog";

const ROOT_MARKERS = [
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  ".git",
];

interface ShellSession {
  conn: Client;
  idleTimer?: NodeJS.Timeout;
  createdAt: number;
  lastUsedAt: number;
}

const SHELL_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SHELL_IDLE_TIMEOUT_MS ?? "60000", 10);
const shellSessionCache = new Map<string, Promise<ShellSession>>();

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function environmentCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

function shellLogPayload(environment: EnvironmentRecord, cacheKey: string): Record<string, unknown> {
  return {
    cacheKey,
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    hostName: environment.hostName,
    port: environment.port,
    user: environment.user,
  };
}

function trimLogText(value: string, limit = 4000): string {
  return value.length > limit ? value.slice(-limit) : value;
}

function disposeShellSession(cacheKey: string, session: ShellSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  shellSessionCache.delete(cacheKey);
  perfLog("shell.session.dispose", {
    cacheKey,
    lifetimeMs: Date.now() - session.createdAt,
    idleTimeoutMs: SHELL_IDLE_TIMEOUT_MS,
  });
  session.conn.end();
}

function scheduleShellSessionDisposal(cacheKey: string, session: ShellSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  perfLog("shell.session.idleScheduled", {
    cacheKey,
    idleTimeoutMs: SHELL_IDLE_TIMEOUT_MS,
    ageMs: Date.now() - session.createdAt,
  });
  session.idleTimer = setTimeout(() => {
    disposeShellSession(cacheKey, session);
  }, SHELL_IDLE_TIMEOUT_MS);
}

async function connectShell(environment: EnvironmentRecord, timeoutMs = 8000): Promise<Client> {
  const cacheKey = environmentCacheKey(environment);
  perfLog("shell.connect.requested", {
    ...shellLogPayload(environment, cacheKey),
    timeoutMs,
    cacheHas: shellSessionCache.has(cacheKey),
    cacheSize: shellSessionCache.size,
  });
  const cached = shellSessionCache.get(cacheKey);
  if (cached) {
    const session = await cached;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    const idleForMs = Date.now() - session.lastUsedAt;
    session.lastUsedAt = Date.now();
    perfLog("shell.connect.reuse", {
      ...shellLogPayload(environment, cacheKey),
      ageMs: Date.now() - session.createdAt,
      idleForMs,
    });
    return session.conn;
  }

  perfLog("shell.connect.miss", {
    ...shellLogPayload(environment, cacheKey),
    timeoutMs,
  });

  const pending = new Promise<ShellSession>((resolve, reject) => {
    const startedAt = Date.now();
    const conn = new Client();
    conn
      .on("ready", () => {
        const session: ShellSession = {
          conn,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
        };
        perfLog("shell.connect.ready", {
          ...shellLogPayload(environment, cacheKey),
          elapsedMs: Date.now() - startedAt,
        });
        conn.on("close", (hadError?: boolean) => {
          shellSessionCache.delete(cacheKey);
          perfLog("shell.connect.closed", {
            ...shellLogPayload(environment, cacheKey),
            hadError: Boolean(hadError),
            ageMs: Date.now() - session.createdAt,
          });
        });
        resolve(session);
      })
      .on("error", (error: Error) => {
        shellSessionCache.delete(cacheKey);
        perfLog("shell.connect.error", {
          ...shellLogPayload(environment, cacheKey),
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
        readyTimeout: timeoutMs,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: 5000,
        keepaliveCountMax: 3,
      });
  });
  shellSessionCache.set(cacheKey, pending);
  const session = await pending;
  return session.conn;
}

async function withShellConnection<T>(
  environment: EnvironmentRecord,
  runner: (conn: Client) => Promise<T>,
): Promise<T> {
  const cacheKey = environmentCacheKey(environment);
  perfLog("shell.connection.checkout", {
    ...shellLogPayload(environment, cacheKey),
    cacheSize: shellSessionCache.size,
  });
  const conn = await connectShell(environment);
  try {
    return await runner(conn);
  } finally {
    const session = await shellSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      session.lastUsedAt = Date.now();
      perfLog("shell.connection.return", {
        ...shellLogPayload(environment, cacheKey),
        reused: true,
        ageMs: Date.now() - session.createdAt,
      });
      scheduleShellSessionDisposal(cacheKey, session);
    } else {
      perfLog("shell.connection.return", {
        ...shellLogPayload(environment, cacheKey),
        reused: false,
        reason: "session mismatch",
      });
      conn.end();
    }
  }
}

export function runRemoteCommand(environment: EnvironmentRecord, command: string): Promise<string> {
  return withShellConnection(environment, (conn) =>
    new Promise((resolve, reject) => {
      const startedAt = Date.now();
      perfLog("shell.exec.start", {
        ...shellLogPayload(environment, environmentCacheKey(environment)),
        mode: "raw",
        command,
      });
      conn.exec(command, (error, stream) => {
        if (error || !stream) {
          perfLog("shell.exec.error", {
            ...shellLogPayload(environment, environmentCacheKey(environment)),
            mode: "raw",
            elapsedMs: Date.now() - startedAt,
            command,
            message: error?.message ?? "failed to run remote command",
          });
          reject(error ?? new Error("failed to run remote command"));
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
          perfLog("shell.exec.close", {
            ...shellLogPayload(environment, environmentCacheKey(environment)),
            mode: "raw",
            elapsedMs: Date.now() - startedAt,
            command,
            code: typeof code === "number" ? code : null,
            signal: signal ?? null,
            stdoutTail: trimLogText(stdout),
            stderrTail: trimLogText(stderr),
          });
          if (stderr.trim()) {
            reject(new Error(stderr.trim()));
            return;
          }
          resolve(stdout.trim());
        });
      });
    }),
  );
}

export interface RemoteShellCommandResult {
  output: string;
  cwd: string;
  exitCode: number;
}

export function runRemoteShellCommand(
  environment: EnvironmentRecord,
  command: string,
  cwd?: string | null,
): Promise<RemoteShellCommandResult> {
  const startDir = cwd || environment.defaultWorkspacePath || "~";
  const cwdMarker = "__CODEX_PWD__";
  const exitMarker = "__CODEX_EXIT__";
  const script = [
    `TARGET_DIR=${shellEscape(startDir)}`,
    `if [ -d "$TARGET_DIR" ]; then cd "$TARGET_DIR"; fi`,
    `{`,
    command,
    `}`,
    `CODE=$?`,
    `printf '\\n${cwdMarker}%s\\n' "$PWD"`,
    `printf '${exitMarker}%s\\n' "$CODE"`,
    "exit 0",
  ].join("\n");

  return withShellConnection(environment, (conn) =>
    new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const cacheKey = environmentCacheKey(environment);
      perfLog("shell.exec.start", {
        ...shellLogPayload(environment, cacheKey),
        mode: "terminal",
        command,
        requestedCwd: cwd ?? null,
        startDir,
      });
      conn.exec(`bash -lc ${shellEscape(script)}`, (error, stream) => {
        if (error || !stream) {
          perfLog("shell.exec.error", {
            ...shellLogPayload(environment, cacheKey),
            mode: "terminal",
            elapsedMs: Date.now() - startedAt,
            command,
            requestedCwd: cwd ?? null,
            startDir,
            message: error?.message ?? "failed to run remote shell command",
          });
          reject(error ?? new Error("failed to run remote shell command"));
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
          const combined = `${stdout}${stderr}`;
          const cwdMatch = combined.match(new RegExp(`${cwdMarker}([^\\n]*)`));
          const exitMatch = combined.match(new RegExp(`${exitMarker}([^\\n]*)`));
          const cleaned = combined
            .replace(new RegExp(`\\n?${cwdMarker}[^\\n]*\\n?`, "g"), "")
            .replace(new RegExp(`\\n?${exitMarker}[^\\n]*\\n?`, "g"), "")
            .trimEnd();
          const resolvedCwd = cwdMatch?.[1]?.trim() || startDir;
          const resolvedExitCode = Number.parseInt(exitMatch?.[1] ?? "1", 10);
          perfLog("shell.exec.close", {
            ...shellLogPayload(environment, cacheKey),
            mode: "terminal",
            elapsedMs: Date.now() - startedAt,
            command,
            requestedCwd: cwd ?? null,
            startDir,
            resolvedCwd,
            parsedExitCode: resolvedExitCode,
            code: typeof code === "number" ? code : null,
            signal: signal ?? null,
            cwdMarkerFound: Boolean(cwdMatch),
            exitMarkerFound: Boolean(exitMatch),
            stdoutTail: trimLogText(stdout),
            stderrTail: trimLogText(stderr),
            combinedTail: trimLogText(combined),
          });
          if (!cwdMatch || !exitMatch) {
            perfLog("shell.exec.parseWarning", {
              ...shellLogPayload(environment, cacheKey),
              mode: "terminal",
              command,
              requestedCwd: cwd ?? null,
              startDir,
              cwdMarkerFound: Boolean(cwdMatch),
              exitMarkerFound: Boolean(exitMatch),
              combinedTail: trimLogText(combined),
            });
          }
          resolve({
            output: cleaned,
            cwd: resolvedCwd,
            exitCode: resolvedExitCode,
          });
        });
      });
    }),
  );
}

function parentDir(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

export function extractPythonImportRoots(content: string): string[] {
  const roots = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const fromMatch = line.match(/^\s*from\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (fromMatch) {
      roots.add(fromMatch[1]);
    }
  }
  return [...roots];
}

export async function detectPythonWorkspaceRoot(
  environment: EnvironmentRecord,
  remotePath: string,
  importRoots: string[] = [],
): Promise<string> {
  const startDir = parentDir(remotePath);
  const fallback = environment.defaultWorkspacePath ?? startDir;
  const markerTests = ROOT_MARKERS.map((marker) => `[ -e "$dir/${marker}" ]`).join(" || ");
  const importRootTests = importRoots.map((root) => `[ -e "$dir/${root}" ]`).join(" && ");
  const script = `
dir=${shellEscape(startDir)}
fallback=${shellEscape(fallback)}
while [ "$dir" != "/" ]; do
  if ${markerTests}; then
    echo "$dir"
    exit 0
  fi
  if [ "${importRoots.length}" -gt 0 ] && ${importRootTests || "false"}; then
    echo "$dir"
    exit 0
  fi
  if [ "$dir" = "$fallback" ]; then
    break
  fi
  dir=$(dirname "$dir")
done
if [ -d "$fallback" ]; then
  echo "$fallback"
else
  echo "$dir"
fi
`.trim();

  const stdout = await runRemoteCommand(environment, script);
  return stdout || fallback;
}

// �����¹��ܣ���ȡ�û���Ŀ¼
export async function getUserHomeDirectory(environment: EnvironmentRecord): Promise<string> {
  const stdout = await runRemoteCommand(environment, "echo $HOME");
  return stdout.trim() || "/";
}

// �����¹��ܣ����·���Ƿ�ΪĿ¼
export async function isRemotePathDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<boolean> {
  const stdout = await runRemoteCommand(environment, `[ -d ${shellEscape(remotePath)} ] && echo "true" || echo "false"`);
  return stdout.trim() === "true";
}

// �����¹��ܣ���ȡ�ļ���Ŀ¼�Ļ�������
export async function getRemotePathBasename(remotePath: string): Promise<string> {
  const normalized = remotePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

// �����¹��ܣ���ȡԶ��·���ĸ�Ŀ¼
export function getRemotePathDirname(remotePath: string): string {
  const normalized = remotePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

// �����¹��ܣ��淶��Զ��·�������� .. �� .��
export function normalizeRemotePath(remotePath: string): string {
  const parts: string[] = [];
  const segments = remotePath.split("/").filter((s) => s && s !== ".");
  
  for (const segment of segments) {
    if (segment === "..") {
      if (parts.length > 0) {
        parts.pop();
      }
    } else {
      parts.push(segment);
    }
  }
  
  const result = "/" + parts.join("/");
  return remotePath.endsWith("/") ? result + "/" : result;
}

// �����¹��ܣ�����Ƿ�Ϊ����·��
export function isRemotePathAbsolute(remotePath: string): boolean {
  return remotePath.startsWith("/");
}

// �����¹��ܣ�ƴ��Զ��·��
export function joinRemotePaths(...paths: string[]): string {
  const filtered = paths.filter((p) => p && p.length > 0);
  if (filtered.length === 0) {
    return "/";
  }
  
  const result = filtered
    .join("/")
    .replace(/\/+/g, "/")
    .replace(/\/\.\//g, "/");
  
  return normalizeRemotePath(result);
}

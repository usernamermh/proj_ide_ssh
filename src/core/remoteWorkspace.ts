import { Client } from "ssh2";
import { EnvironmentRecord } from "./types";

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
}

const SHELL_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SHELL_IDLE_TIMEOUT_MS ?? "60000", 10);
const shellSessionCache = new Map<string, Promise<ShellSession>>();

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function environmentCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

function disposeShellSession(cacheKey: string, session: ShellSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  shellSessionCache.delete(cacheKey);
  session.conn.end();
}

function scheduleShellSessionDisposal(cacheKey: string, session: ShellSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    disposeShellSession(cacheKey, session);
  }, SHELL_IDLE_TIMEOUT_MS);
}

async function connectShell(environment: EnvironmentRecord, timeoutMs = 8000): Promise<Client> {
  const cacheKey = environmentCacheKey(environment);
  const cached = shellSessionCache.get(cacheKey);
  if (cached) {
    const session = await cached;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    return session.conn;
  }

  const pending = new Promise<ShellSession>((resolve, reject) => {
    const conn = new Client();
    conn
      .on("ready", () => {
        const session: ShellSession = { conn };
        conn.on("close", () => {
          shellSessionCache.delete(cacheKey);
        });
        resolve(session);
      })
      .on("error", (error: Error) => {
        shellSessionCache.delete(cacheKey);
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
  const conn = await connectShell(environment);
  try {
    return await runner(conn);
  } finally {
    const session = await shellSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleShellSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

export function runRemoteCommand(environment: EnvironmentRecord, command: string): Promise<string> {
  return withShellConnection(environment, (conn) =>
    new Promise((resolve, reject) => {
      conn.exec(command, (error, stream) => {
        if (error || !stream) {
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
        stream.on("close", () => {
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
      conn.exec(`bash -lc ${shellEscape(script)}`, (error, stream) => {
        if (error || !stream) {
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
        stream.on("close", () => {
          const combined = `${stdout}${stderr}`;
          const cwdMatch = combined.match(new RegExp(`${cwdMarker}([^\\n]*)`));
          const exitMatch = combined.match(new RegExp(`${exitMarker}([^\\n]*)`));
          const cleaned = combined
            .replace(new RegExp(`\\n?${cwdMarker}[^\\n]*\\n?`, "g"), "")
            .replace(new RegExp(`\\n?${exitMarker}[^\\n]*\\n?`, "g"), "")
            .trimEnd();
          resolve({
            output: cleaned,
            cwd: cwdMatch?.[1]?.trim() || startDir,
            exitCode: Number.parseInt(exitMatch?.[1] ?? "1", 10),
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

// 添加新功能：获取用户主目录
export async function getUserHomeDirectory(environment: EnvironmentRecord): Promise<string> {
  const stdout = await runRemoteCommand(environment, "echo $HOME");
  return stdout.trim() || "/";
}

// 添加新功能：检查路径是否为目录
export async function isRemotePathDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<boolean> {
  const stdout = await runRemoteCommand(environment, `[ -d ${shellEscape(remotePath)} ] && echo "true" || echo "false"`);
  return stdout.trim() === "true";
}

// 添加新功能：获取文件或目录的基础名称
export async function getRemotePathBasename(remotePath: string): Promise<string> {
  const normalized = remotePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

// 添加新功能：获取远程路径的父目录
export function getRemotePathDirname(remotePath: string): string {
  const normalized = remotePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

// 添加新功能：规范化远程路径（处理 .. 和 .）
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

// 添加新功能：检查是否为绝对路径
export function isRemotePathAbsolute(remotePath: string): boolean {
  return remotePath.startsWith("/");
}

// 添加新功能：拼接远程路径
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

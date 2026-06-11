import { EnvironmentRecord } from "./types";
import { environmentCacheKey, execSshCommand, trimLogText } from "./sshSessionPool";
import { perfLog } from "./perfLog";

const ROOT_MARKERS = [
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  ".git",
];

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function runRemoteCommand(environment: EnvironmentRecord, command: string): Promise<string> {
  return execSshCommand(environment, command, {
    logLabel: "shared-shell",
    mode: "raw",
  }).then((result) => {
    if (result.stderr.trim()) {
      throw new Error(result.stderr.trim());
    }
    return result.stdout.trim();
  });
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
  const cwdMarker = "__CODEX_CWD__";
  const exitMarker = "__CODEX_EXIT__";
  const script = [
    `TARGET_DIR=${shellEscape(startDir)}`,
    `if [ -d "$TARGET_DIR" ]; then cd "$TARGET_DIR"; fi`,
    `{`,
    command,
    `}`,
    `CODE=$?`,
    `printf '\\n${cwdMarker}\\n%s\\n' "$PWD"`,
    `printf '${exitMarker}\\n%s\\n' "$CODE"`,
    "exit 0",
  ].join("\n");

  return execSshCommand(environment, `bash -lc ${shellEscape(script)}`, {
    logLabel: "shared-shell",
    mode: "terminal",
  }).then((result) => {
    const combined = `${result.stdout}${result.stderr}`;
    const lines = combined.replace(/\r\n/g, "\n").split("\n");
    let cwdIndex = -1;
    let exitIndex = -1;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (exitIndex === -1 && lines[index] === exitMarker) {
        exitIndex = index;
        continue;
      }
      if (cwdIndex === -1 && lines[index] === cwdMarker) {
        cwdIndex = index;
        if (exitIndex !== -1) {
          break;
        }
      }
    }
    const cwdValue = cwdIndex >= 0 ? (lines[cwdIndex + 1] ?? "").trim() : "";
    const exitValue = exitIndex >= 0 ? (lines[exitIndex + 1] ?? "").trim() : "";
    const markerLines = new Set<number>();
    if (cwdIndex >= 0) {
      markerLines.add(cwdIndex);
      markerLines.add(cwdIndex + 1);
    }
    if (exitIndex >= 0) {
      markerLines.add(exitIndex);
      markerLines.add(exitIndex + 1);
    }
    const cleaned = lines
      .filter((_line, index) => !markerLines.has(index))
      .join("\n")
      .replace(/\n+$/g, "");
    const resolvedCwd = cwdValue || startDir;
    const resolvedExitCode = Number.parseInt(exitValue || "1", 10);
    if (cwdIndex === -1 || exitIndex === -1 || Number.isNaN(resolvedExitCode)) {
      const cacheKey = environmentCacheKey(environment);
      perfLog("shell.exec.parseWarning", {
        cacheKey,
        command,
        combinedTail: trimLogText(combined),
        cwdMarkerFound: cwdIndex >= 0,
        environmentId: environment.id,
        exitMarkerFound: exitIndex >= 0,
        hostAlias: environment.hostAlias,
        requestedCwd: cwd ?? null,
        parsedCwd: cwdValue,
        parsedExitCode: exitValue,
        startDir,
      });
    }
    return {
      output: cleaned,
      cwd: resolvedCwd,
      exitCode: resolvedExitCode,
    };
  });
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

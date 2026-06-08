import { Client } from "ssh2";
import { EnvironmentRecord } from "./types";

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
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn
      .on("ready", () => {
        conn.exec(command, (error, stream) => {
          if (error || !stream) {
            conn.end();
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
            conn.end();
            if (stderr.trim()) {
              reject(new Error(stderr.trim()));
              return;
            }
            resolve(stdout.trim());
          });
        });
      })
      .on("error", (error: Error) => {
        reject(error);
      })
      .connect({
        host: environment.hostName,
        port: environment.port,
        username: environment.user,
        password: environment.importedPassword || undefined,
        readyTimeout: 8000,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: 1000,
      });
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

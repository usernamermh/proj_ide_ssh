import { Client, ClientChannel } from "ssh2";
import {
  EnvironmentRecord,
  LspCompletionItem,
  LspHoverResult,
  LspLocation,
  LspPosition,
} from "./types";

interface PythonIntelPayload {
  mode: "hover" | "definition" | "completion";
  workspacePath: string;
  path: string;
  content: string;
  line: number;
  character: number;
}

interface PythonIntelResponse {
  hover?: LspHoverResult | null;
  definitions?: LspLocation[];
  completions?: LspCompletionItem[];
}

interface JsonLineResponse {
  id: number;
  ok: boolean;
  error?: string;
  result?: PythonIntelResponse;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildDaemonSource(): string {
  return `
import json
import sys
import traceback

import jedi

def definition_item(item, fallback_path):
    module_path = str(item.module_path) if item.module_path else fallback_path
    return {
        "uri": f"file://{module_path}",
        "range": {
            "start": {
                "line": max((item.line or 1) - 1, 0),
                "character": max(item.column or 0, 0),
            },
            "end": {
                "line": max((item.line or 1) - 1, 0),
                "character": max((item.column or 0) + len(item.name or ""), 0),
            },
        },
    }

PROJECTS = {}

def get_project(workspace_path):
    project = PROJECTS.get(workspace_path)
    if project is None:
        project = jedi.Project(path=workspace_path)
        PROJECTS[workspace_path] = project
    return project

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        envelope = json.loads(raw)
        request_id = int(envelope["id"])
        payload = envelope["payload"]
        project = get_project(payload["workspacePath"])
        script = jedi.Script(code=payload["content"], path=payload["path"], project=project)
        line = int(payload["line"]) + 1
        character = int(payload["character"])
        mode = payload["mode"]

        if mode == "hover":
            inferred = script.infer(line=line, column=character)
            if inferred:
                target = inferred[0]
                result = {
                    "hover": {
                        "contents": f"{target.name}: {target.type}\\n\\n{target.docstring(raw=True)}"
                    }
                }
            else:
                result = {"hover": None}
        elif mode == "definition":
            items = [
                definition_item(item, payload["path"])
                for item in script.goto(
                    line=line,
                    column=character,
                    follow_imports=True,
                    follow_builtin_imports=False,
                )
            ]
            result = {"definitions": items}
        elif mode == "completion":
            items = []
            for item in script.complete(line=line, column=character):
                items.append({
                    "label": item.name,
                    "kind": 13,
                    "detail": item.type,
                    "documentation": item.docstring(raw=True),
                    "insertText": item.complete,
                })
            result = {"completions": items}
        else:
            result = {}

        sys.stdout.write(json.dumps({"id": request_id, "ok": True, "result": result}) + "\\n")
        sys.stdout.flush()
    except Exception as exc:
        fallback_id = 0
        try:
            fallback_id = int(envelope.get("id", 0))
        except Exception:
            fallback_id = 0
        sys.stdout.write(json.dumps({
            "id": fallback_id,
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
        }) + "\\n")
        sys.stdout.flush()
`.trim();
}

async function runPythonIntelRequest(
  environment: EnvironmentRecord,
  payload: PythonIntelPayload,
): Promise<PythonIntelResponse> {
  const bootstrap = buildDaemonSource();
  const encoded = Buffer.from(bootstrap, "utf8").toString("base64");
  const command = `python3 -u -c ${shellEscape(
    `import base64; exec(base64.b64decode("${encoded}").decode("utf-8"))`,
  )}`;

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    let buffer = "";
    let stream: ClientChannel | null = null;

    const finish = (error?: Error, result?: PythonIntelResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        stream?.close();
      } catch {
        // ignore
      }
      try {
        conn.end();
      } catch {
        // ignore
      }
      if (error) {
        reject(error);
        return;
      }
      resolve(result || {});
    };

    const handleBuffer = () => {
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line) {
          continue;
        }
        const response = JSON.parse(line) as JsonLineResponse;
        if (!response.ok) {
          finish(new Error(response.error || "remote python intel request failed"));
          return;
        }
        finish(undefined, response.result || {});
        return;
      }
    };

    conn
      .on("ready", () => {
        conn.exec(command, (error, channel) => {
          if (error || !channel) {
            finish(error ?? new Error("failed to start remote python intel command"));
            return;
          }
          stream = channel;
          channel.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            handleBuffer();
          });
          channel.stderr.on("data", (chunk: Buffer) => {
            const message = chunk.toString("utf8").trim();
            if (message) {
              finish(new Error(message));
            }
          });
          channel.on("close", () => {
            if (!settled) {
              finish(new Error("remote python intel stream closed before responding"));
            }
          });
          channel.on("error", (streamError: Error) => {
            finish(streamError);
          });
          channel.write(`${JSON.stringify({ id: 1, payload })}\n`);
        });
      })
      .on("error", (error: Error) => {
        finish(error);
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

function buildPayload(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
  position: LspPosition,
  mode: PythonIntelPayload["mode"],
): PythonIntelPayload {
  return {
    mode,
    workspacePath: environment.defaultWorkspacePath ?? pathDir(remotePath),
    path: remotePath,
    content,
    line: position.line,
    character: position.character,
  };
}

export async function pythonHover(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
  position: LspPosition,
): Promise<LspHoverResult | null> {
  const payload = await runPythonIntelRequest(
    environment,
    buildPayload(environment, remotePath, content, position, "hover"),
  );
  return payload.hover ?? null;
}

export async function pythonDefinition(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
  position: LspPosition,
): Promise<LspLocation[]> {
  const payload = await runPythonIntelRequest(
    environment,
    buildPayload(environment, remotePath, content, position, "definition"),
  );
  return payload.definitions ?? [];
}

export async function pythonCompletion(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
  position: LspPosition,
): Promise<LspCompletionItem[]> {
  const payload = await runPythonIntelRequest(
    environment,
    buildPayload(environment, remotePath, content, position, "completion"),
  );
  return payload.completions ?? [];
}



function pathDir(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

// 完善 warmPythonIntel 实现 - 预热 Python Jedi 环境
export async function warmPythonIntel(environment: EnvironmentRecord): Promise<void> {
  if (!environment.defaultWorkspacePath) {
    return;
  }

  const payload: PythonIntelPayload = {
    mode: "completion",
    workspacePath: environment.defaultWorkspacePath,
    path: environment.defaultWorkspacePath,
    content: "# Warm up Jedi\nimport sys",
    line: 1,
    character: 0,
  };

  try {
    // 异步预热，不阻塞主流程
    runPythonIntelRequest(environment, payload).catch(() => {
      // 预热失败静默处理
    });
  } catch {
    // 预热失败静默处理
  }
}

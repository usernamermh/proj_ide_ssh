import { perfLog } from "./perfLog";
import { execSshCommand, trimLogText } from "./sshSessionPool";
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
  ok: boolean;
  error?: string;
  result?: PythonIntelResponse;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function pathDir(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

function buildWorkerSource(payloadBase64: string): string {
  return `
import base64
import json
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

payload = json.loads(base64.b64decode("${payloadBase64}").decode("utf-8"))

try:
    project = jedi.Project(path=payload["workspacePath"])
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

    print(json.dumps({"ok": True, "result": result}))
except Exception as exc:
    print(json.dumps({
        "ok": False,
        "error": f"{type(exc).__name__}: {exc}",
        "traceback": traceback.format_exc(),
    }))
`.trim();
}

async function runPythonIntelRequest(
  environment: EnvironmentRecord,
  payload: PythonIntelPayload,
): Promise<PythonIntelResponse> {
  const payloadBase64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const workerSource = buildWorkerSource(payloadBase64);
  const encodedSource = Buffer.from(workerSource, "utf8").toString("base64");
  const command = `python3 -u -c ${shellEscape(
    `import base64; exec(base64.b64decode("${encodedSource}").decode("utf-8"))`,
  )}`;

  perfLog("pythonIntel.requested", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    mode: payload.mode,
    remotePath: payload.path,
    workspacePath: payload.workspacePath,
  });

  const result = await execSshCommand(environment, command, {
    logLabel: "shared-python-intel",
    mode: `python-intel:${payload.mode}`,
  });

  if (result.stderr.trim()) {
    perfLog("pythonIntel.error", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      mode: payload.mode,
      remotePath: payload.path,
      stderrTail: trimLogText(result.stderr),
    });
    throw new Error(result.stderr.trim());
  }

  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const responseLine = lines[lines.length - 1];
  if (!responseLine) {
    throw new Error("remote python intel returned no output");
  }

  const response = JSON.parse(responseLine) as JsonLineResponse;
  if (!response.ok) {
    perfLog("pythonIntel.error", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      mode: payload.mode,
      remotePath: payload.path,
      stdoutTail: trimLogText(result.stdout),
      message: response.error ?? "remote python intel request failed",
    });
    throw new Error(response.error || "remote python intel request failed");
  }

  perfLog("pythonIntel.result", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    mode: payload.mode,
    remotePath: payload.path,
    elapsedMs: result.elapsedMs,
  });

  return response.result || {};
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

  void runPythonIntelRequest(environment, payload).catch(() => {
    // Warmup is opportunistic.
  });
}

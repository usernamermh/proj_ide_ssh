import { Client, ClientChannel } from "ssh2";
import {
  EnvironmentRecord,
  LspCompletionItem,
  LspHoverResult,
  LspLocation,
  LspPosition,
} from "./types";

// ========== 连接缓存池 ==========
interface PythonIntelSession {
  conn: Client;
  stream: ClientChannel | null;
  lastActiveAt: number;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

const pythonIntelCache = new Map<string, PythonIntelSession>();
const PYTHON_INTEL_IDLE_TIMEOUT_MS = 60000; // 60秒无活动自动关闭
const HEARTBEAT_INTERVAL_MS = 10000; // 10秒心跳保活

function getPythonIntelCacheKey(env: EnvironmentRecord): string {
  return `${env.user}@${env.hostName}:${env.port}`;
}

function isConnectionAlive(session: PythonIntelSession): boolean {
  // 检查连接是否仍然可用
  try {
    // 使用类型断言检查内部状态
    const conn = session.conn as unknown as { _channel?: { closing?: boolean } };
    return session.conn !== null && conn._channel !== undefined && conn._channel?.closing !== true;
  } catch {
    return false;
  }
}

function cleanupSession(session: PythonIntelSession): void {
  if (session.heartbeatTimer) {
    clearInterval(session.heartbeatTimer);
    session.heartbeatTimer = null;
  }
  try {
    session.stream?.close();
  } catch { /* ignore */ }
  try {
    session.conn?.end();
  } catch { /* ignore */ }
}

// 清理过期连接（每30秒检查一次）
setInterval(() => {
  const now = Date.now();
  const entries = Array.from(pythonIntelCache.entries());
  for (const [key, session] of entries) {
    if (now - session.lastActiveAt > PYTHON_INTEL_IDLE_TIMEOUT_MS) {
      cleanupSession(session);
      pythonIntelCache.delete(key);
    }
  }
}, 30000);

// 获取或创建Python Intel专用连接
async function getOrCreatePythonIntelConnection(
  environment: EnvironmentRecord
): Promise<PythonIntelSession> {
  const cacheKey = getPythonIntelCacheKey(environment);
  let session = pythonIntelCache.get(cacheKey);

  if (session && isConnectionAlive(session)) {
    session.lastActiveAt = Date.now();
    return session;
  }

  // 连接已失效，清理后重建
  if (session) {
    cleanupSession(session);
    pythonIntelCache.delete(cacheKey);
  }

  // 新建连接
  const conn = await new Promise<Client>((resolve, reject) => {
    const c = new Client();
    c.on("ready", () => resolve(c));
    c.on("error", reject);
    c.connect({
      host: environment.hostName,
      port: environment.port,
      username: environment.user,
      password: environment.importedPassword || undefined,
      readyTimeout: 8000,
      tryKeyboard: Boolean(environment.importedPassword),
      keepaliveInterval: 5000,
      keepaliveCountMax: 3,
    });
  });

  // 创建session并启动心跳
  const newSession: PythonIntelSession = {
    conn,
    stream: null,
    lastActiveAt: Date.now(),
    heartbeatTimer: null,
  };

  // 心跳保活
  newSession.heartbeatTimer = setInterval(async () => {
    const s = pythonIntelCache.get(cacheKey);
    if (!s || !isConnectionAlive(s)) {
      return;
    }
    // 发送心跳命令
    s.conn.exec("echo >/dev/null 2>&1", (err) => {
      if (err) {
        // 心跳失败，可能连接已断开
        cleanupSession(s);
        pythonIntelCache.delete(cacheKey);
      }
    });
  }, HEARTBEAT_INTERVAL_MS);

  pythonIntelCache.set(cacheKey, newSession);
  return newSession;
}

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

  // 获取复用连接
  const session = await getOrCreatePythonIntelConnection(environment);
  const conn = session.conn;

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    let stream: ClientChannel | null = null;

    const finish = (error?: Error, result?: PythonIntelResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      // 只关闭stream，不关闭连接（复用）
      try {
        stream?.close();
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

    // 复用连接执行命令
    conn.exec(command, (error, channel) => {
      if (error || !channel) {
        // 执行失败可能是连接问题，清理缓存，下次重试
        const cacheKey = getPythonIntelCacheKey(environment);
        cleanupSession(session);
        pythonIntelCache.delete(cacheKey);
        finish(error ?? new Error("failed to start remote python intel command"));
        return;
      }
      stream = channel;
      session.stream = channel; // 保存引用
      session.lastActiveAt = Date.now(); // 更新活跃时间
      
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

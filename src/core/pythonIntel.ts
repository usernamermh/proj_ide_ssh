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

interface CachedClientEntry {
  client: Client;
  ready: Promise<Client>;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function getClientCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
}

const clientCache = new Map<string, CachedClientEntry>();

function clearCachedClient(cacheKey: string): void {
  const existing = clientCache.get(cacheKey);
  if (!existing) {
    return;
  }
  try {
    existing.client.end();
  } catch (_error) {
    // ignore
  }
  clientCache.delete(cacheKey);
}

function getOrCreateClient(environment: EnvironmentRecord): Promise<Client> {
  const cacheKey = getClientCacheKey(environment);
  const existing = clientCache.get(cacheKey);
  if (existing) {
    return existing.ready;
  }

  const client = new Client();
  const ready = new Promise<Client>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clientCache.delete(cacheKey);
      reject(error);
    };

    client
      .on("ready", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(client);
      })
      .on("error", (error: Error) => {
        fail(error);
      })
      .on("close", () => {
        clientCache.delete(cacheKey);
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

  clientCache.set(cacheKey, { client, ready });
  return ready;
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

class RemotePythonIntelSession {
  private readonly environment: EnvironmentRecord;
  private stream: ClientChannel | null = null;
  private startupPromise: Promise<void> | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    {
      resolve: (value: PythonIntelResponse) => void;
      reject: (reason?: unknown) => void;
    }
  >();

  constructor(environment: EnvironmentRecord) {
    this.environment = environment;
  }

  async ensureStarted(): Promise<void> {
    if (this.stream) {
      return;
    }
    if (this.startupPromise) {
      return this.startupPromise;
    }

    const bootstrap = buildDaemonSource();
    const encoded = Buffer.from(bootstrap, "utf8").toString("base64");
    const command = `python3 -u -c ${shellEscape(
      `import base64; exec(base64.b64decode("${encoded}").decode("utf-8"))`,
    )}`;

    this.startupPromise = (async () => {
      const client = await getOrCreateClient(this.environment);
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec(command, (error, channel) => {
          if (error || !channel) {
            reject(error ?? new Error("failed to start remote python intel daemon"));
            return;
          }
          resolve(channel);
        });
      });

      this.stream = stream;
      this.buffer = "";

      stream.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        this.drainBuffer();
      });
      stream.stderr.on("data", (chunk: Buffer) => {
        const message = chunk.toString("utf8").trim();
        if (!message) {
          return;
        }
        this.rejectAll(new Error(message));
        this.dispose();
      });
      stream.on("close", () => {
        this.rejectAll(new Error("remote python intel stream closed"));
        this.dispose();
      });
      stream.on("error", (error: Error) => {
        this.rejectAll(error);
        this.dispose();
      });
    })();

    try {
      await this.startupPromise;
    } finally {
      this.startupPromise = null;
    }
  }

  async request(payload: PythonIntelPayload): Promise<PythonIntelResponse> {
    await this.ensureStarted();
    const stream = this.stream;
    if (!stream) {
      throw new Error("remote python intel stream is not available");
    }

    const id = this.nextId++;
    const envelope = JSON.stringify({ id, payload }) + "\n";
    const responsePromise = new Promise<PythonIntelResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    stream.write(envelope);
    return responsePromise;
  }

  warm(): Promise<void> {
    return this.request({
      mode: "hover",
      workspacePath: this.environment.defaultWorkspacePath || "/",
      path: this.environment.defaultWorkspacePath || "/",
      content: "x = 1\nx\n",
      line: 1,
      character: 0,
    }).then(() => undefined);
  }

  dispose(): void {
    try {
      this.stream?.close();
    } catch (_error) {
      // ignore
    }
    this.stream = null;
    this.buffer = "";
  }

  private drainBuffer(): void {
    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      const payload = JSON.parse(line) as JsonLineResponse;
      const pending = this.pending.get(payload.id);
      if (!pending) {
        continue;
      }
      this.pending.delete(payload.id);
      if (!payload.ok) {
        pending.reject(new Error(payload.error || "remote python intel request failed"));
        continue;
      }
      pending.resolve(payload.result || {});
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

const sessionCache = new Map<string, RemotePythonIntelSession>();

function getOrCreateSession(environment: EnvironmentRecord): RemotePythonIntelSession {
  const cacheKey = getClientCacheKey(environment);
  let session = sessionCache.get(cacheKey);
  if (!session) {
    session = new RemotePythonIntelSession(environment);
    sessionCache.set(cacheKey, session);
  }
  return session;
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
  const payload = await getOrCreateSession(environment).request(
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
  const payload = await getOrCreateSession(environment).request(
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
  const payload = await getOrCreateSession(environment).request(
    buildPayload(environment, remotePath, content, position, "completion"),
  );
  return payload.completions ?? [];
}

export async function warmPythonIntel(environment: EnvironmentRecord): Promise<void> {
  await getOrCreateSession(environment).warm();
}

function pathDir(path: string): string {
  const normalized = path.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index);
}

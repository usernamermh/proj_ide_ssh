import { Client, ClientChannel } from "ssh2";
import { acquireSshLease, releaseSshLease, SshLease, trimLogText } from "./sshSessionPool";
import { perfLog } from "./perfLog";
import {
  EnvironmentRecord,
  LspCompletionItem,
  LspDiagnostic,
  LspHoverResult,
  LspLocation,
  LspPosition,
} from "./types";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcServerRequest extends JsonRpcNotification {
  id: number;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface PublishDiagnosticsParams {
  uri: string;
  diagnostics: LspDiagnostic[];
}

interface TextDocumentState {
  version: number;
  text: string;
  languageId: string;
  isOpen: boolean;
}

function remotePathToUri(path: string): string {
  return `file://${path}`;
}

function uriToRemotePath(uri: string): string {
  return uri.replace(/^file:\/\//, "");
}

function formatJsonRpcMessage(payload: JsonRpcRequest | JsonRpcNotification): string {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const LSP_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_LSP_IDLE_TIMEOUT_MS ?? "300000", 10);

function summarizeRpcParams(method: string, params: unknown): Record<string, unknown> {
  if (!params || typeof params !== "object") {
    return {};
  }
  if (method === "initialize") {
    const payload = params as {
      rootUri?: string;
      rootPath?: string;
      workspaceFolders?: Array<{ uri?: string; name?: string }>;
    };
    return {
      rootUri: payload.rootUri ?? "",
      rootPath: payload.rootPath ?? "",
      workspaceFolders: payload.workspaceFolders?.map((item) => item.uri ?? item.name ?? "") ?? [],
    };
  }
  if (method === "textDocument/didOpen") {
    const payload = params as {
      textDocument?: { uri?: string; languageId?: string; version?: number; text?: string };
    };
    return {
      uri: payload.textDocument?.uri ?? "",
      languageId: payload.textDocument?.languageId ?? "",
      version: payload.textDocument?.version ?? null,
      textLength: payload.textDocument?.text?.length ?? 0,
    };
  }
  if (method === "textDocument/didChange") {
    const payload = params as {
      textDocument?: { uri?: string; version?: number };
      contentChanges?: Array<{ text?: string }>;
    };
    return {
      uri: payload.textDocument?.uri ?? "",
      version: payload.textDocument?.version ?? null,
      textLength: payload.contentChanges?.[0]?.text?.length ?? 0,
    };
  }
  if (method === "textDocument/didSave") {
    const payload = params as { textDocument?: { uri?: string } };
    return {
      uri: payload.textDocument?.uri ?? "",
    };
  }
  if (
    method === "textDocument/hover" ||
    method === "textDocument/definition" ||
    method === "textDocument/completion"
  ) {
    const payload = params as {
      textDocument?: { uri?: string };
      position?: { line?: number; character?: number };
    };
    return {
      uri: payload.textDocument?.uri ?? "",
      line: payload.position?.line ?? null,
      character: payload.position?.character ?? null,
    };
  }
  if (method === "workspace/configuration") {
    const payload = params as { items?: Array<{ section?: string; scopeUri?: string }> };
    return {
      items:
        payload.items?.map((item) => ({
          section: item.section ?? "",
          scopeUri: item.scopeUri ?? "",
        })) ?? [],
    };
  }
  return {};
}

export class RemoteLspSession {
  private readonly environment: EnvironmentRecord;
  private client: Client | null = null;
  private sshLease: SshLease | null = null;
  private stream: ClientChannel | null = null;
  private recvBuffer = Buffer.alloc(0);
  private nextId = 1;
  private isInitialized = false;
  private startupPromise: Promise<void> | null = null;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }
  >();
  private readonly diagnostics = new Map<string, LspDiagnostic[]>();
  private readonly documents = new Map<string, TextDocumentState>();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly status = {
    connected: false,
    initialized: false,
    serverCommand: "pyright-langserver --stdio",
    workspacePath: "",
    lastError: "",
  };
  private recentStdoutTail = "";
  private recentStderrTail = "";

  constructor(environment: EnvironmentRecord) {
    this.environment = environment;
  }

  getStatus(): Record<string, unknown> {
    return {
      ...this.status,
      openDocuments: [...this.documents.keys()],
    };
  }

  getDiagnostics(remotePath: string): LspDiagnostic[] {
    return this.diagnostics.get(remotePathToUri(remotePath)) ?? [];
  }

  simulateTransportDrop(reason = "remote LSP transport dropped"): void {
    this.closeTransport(reason);
    this.resetRuntimeState(reason);
  }

  dispose(reason = "remote LSP session disposed"): void {
    for (const pending of this.pending.values()) {
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    this.closeTransport(reason);
    this.resetRuntimeState(reason);
  }

  async ensureStarted(): Promise<void> {
    this.cancelIdleDisposal();
    if (this.isInitialized && this.stream) {
      perfLog("lsp.ensureStarted.reuse", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath || this.environment.defaultWorkspacePath || "",
      });
      return;
    }
    if (this.startupPromise) {
      return this.startupPromise;
    }

    const workspacePath = this.environment.defaultWorkspacePath;
    if (!workspacePath) {
      throw new Error("workspace path is missing for LSP startup");
    }

    this.startupPromise = new Promise<void>(async (resolve, reject) => {
      const startedAt = Date.now();
      let settled = false;
      let lease: SshLease | null = null;

      const finish = (error?: Error) => {
        if (!settled) {
          settled = true;
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        }
      };

      try {
        lease = await acquireSshLease(this.environment, {
          logLabel: "shared-lsp",
          keepaliveInterval: 1000,
          readyTimeoutMs: 15000,
        });
      } catch (error) {
        const startupError = error instanceof Error ? error : new Error(String(error));
        this.status.lastError = startupError.message;
        perfLog("lsp.start.error", {
          environmentId: this.environment.id,
          hostAlias: this.environment.hostAlias,
          workspacePath,
          elapsedMs: Date.now() - startedAt,
          stage: "connect",
          message: startupError.message,
        });
        finish(startupError);
        return;
      }

      const client = lease.conn;
      const command = `cd ${shellEscape(workspacePath)} && pyright-langserver --stdio`;
      perfLog("lsp.start.command", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath,
        command,
      });
      client.exec(command, async (error, stream) => {
        if (error || !stream) {
          perfLog("lsp.start.error", {
            environmentId: this.environment.id,
            hostAlias: this.environment.hostAlias,
            workspacePath,
            elapsedMs: Date.now() - startedAt,
            stage: "exec",
            message: error?.message ?? "failed to start remote LSP process",
          });
          if (lease) {
            await releaseSshLease(this.environment, lease, {
              logLabel: "shared-lsp",
              keepaliveInterval: 1000,
              readyTimeoutMs: 15000,
            });
          }
          finish(error ?? new Error("failed to start remote LSP process"));
          return;
        }

        this.client = client;
        this.sshLease = lease;
        this.stream = stream;
        this.status.connected = true;
        this.status.serverCommand = command;
        this.status.workspacePath = workspacePath;
        this.attachStreamHandlers(stream);
        perfLog("lsp.start", {
          environmentId: this.environment.id,
          hostAlias: this.environment.hostAlias,
          workspacePath,
          elapsedMs: Date.now() - startedAt,
          command,
        });
        finish();
      });
    });
    try {
      await this.startupPromise;
      const rootUri = remotePathToUri(workspacePath);
      await this.request("initialize", {
        processId: process.pid,
        rootUri,
        rootPath: workspacePath,
        workspaceFolders: [
          {
            uri: rootUri,
            name: this.environment.hostAlias,
          },
        ],
        capabilities: {
          workspace: {
            configuration: true,
          },
          textDocument: {
            synchronization: {
              didSave: true,
              dynamicRegistration: false,
              willSave: false,
            },
            completion: {
              completionItem: {
                documentationFormat: ["plaintext", "markdown"],
                snippetSupport: false,
              },
            },
            hover: {
              contentFormat: ["markdown", "plaintext"],
            },
          },
        },
        clientInfo: {
          name: "proj-ide-ssh",
          version: "0.1.0",
        },
      });
      this.notify("initialized", {});
      this.isInitialized = true;
      this.status.initialized = true;
      this.status.lastError = "";
      this.reopenKnownDocuments();
    } finally {
      this.startupPromise = null;
    }
  }

  async openDocument(remotePath: string, text: string, languageId = "python"): Promise<void> {
    await this.performWithRestart(async () => {
      await this.ensureStarted();
      const uri = remotePathToUri(remotePath);
      const existing = this.documents.get(uri);
      if (existing) {
        if (existing.text !== text) {
          await this.changeDocument(remotePath, text);
        }
        return;
      }
      this.documents.set(uri, {
        version: 1,
        text,
        languageId,
        isOpen: true,
      });
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text,
        },
      });
    });
  }

  async changeDocument(remotePath: string, text: string): Promise<void> {
    await this.performWithRestart(async () => {
      await this.ensureStarted();
      const uri = remotePathToUri(remotePath);
      const existing = this.documents.get(uri);
      if (!existing) {
        await this.openDocument(remotePath, text);
        return;
      }

      const nextVersion = existing.version + 1;
      this.documents.set(uri, {
        ...existing,
        version: nextVersion,
        text,
      });
      this.notify("textDocument/didChange", {
        textDocument: {
          uri,
          version: nextVersion,
        },
        contentChanges: [{ text }],
      });
    });
  }

  async saveDocument(remotePath: string): Promise<void> {
    await this.performWithRestart(async () => {
      await this.ensureStarted();
      const uri = remotePathToUri(remotePath);
      this.notify("textDocument/didSave", {
        textDocument: { uri },
      });
    });
  }

  async hover(remotePath: string, position: LspPosition): Promise<LspHoverResult | null> {
    await this.ensureStarted();
    const result = await this.requestWithRestart("textDocument/hover", {
      textDocument: { uri: remotePathToUri(remotePath) },
      position,
    });
    if (!result) {
      return null;
    }

    const hoverPayload = result as {
      contents?: unknown;
      range?: LspHoverResult["range"];
    };

    return {
      contents: this.stringifyHoverContents(hoverPayload.contents),
      range: hoverPayload.range,
    };
  }

  async definition(remotePath: string, position: LspPosition): Promise<LspLocation[]> {
    await this.ensureStarted();
    const result = await this.requestWithRestart("textDocument/definition", {
      textDocument: { uri: remotePathToUri(remotePath) },
      position,
    });
    if (!result) {
      return [];
    }
    return (Array.isArray(result) ? result : [result]) as LspLocation[];
  }

  async completion(remotePath: string, position: LspPosition): Promise<LspCompletionItem[]> {
    await this.ensureStarted();
    const result = await this.requestWithRestart("textDocument/completion", {
      textDocument: { uri: remotePathToUri(remotePath) },
      position,
    });
    if (!result) {
      return [];
    }

    if (Array.isArray(result)) {
      return result as LspCompletionItem[];
    }

    const completionList = result as { items?: LspCompletionItem[] };
    return completionList.items ?? [];
  }

  private stringifyHoverContents(contents: unknown): string {
    if (!contents) {
      return "";
    }
    if (typeof contents === "string") {
      return contents;
    }
    if (Array.isArray(contents)) {
      return contents.map((item) => this.stringifyHoverContents(item)).join("\n\n");
    }
    if (typeof contents === "object") {
      const payload = contents as { language?: string; value?: string; kind?: string };
      if (typeof payload.value === "string") {
        return payload.value;
      }
      if (typeof payload.kind === "string") {
        return payload.kind;
      }
    }
    return String(contents);
  }

  private attachStreamHandlers(stream: ClientChannel): void {
    this.recentStdoutTail = "";
    this.recentStderrTail = "";

    stream.on("data", (chunk: Buffer) => {
      this.recentStdoutTail = `${this.recentStdoutTail}${chunk.toString("utf8")}`.slice(-4000);
      this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);
      this.drainMessages();
    });
    stream.stderr.on("data", (chunk: Buffer) => {
      const message = chunk.toString("utf8");
      this.recentStderrTail = `${this.recentStderrTail}${message}`.slice(-4000);
      this.status.lastError = message.trim() || this.status.lastError;
      perfLog("lsp.stream.stderr", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        message: trimLogText(message.trim()),
      });
    });
    stream.on("exit", (code: number | null, signal: string | null) => {
      const exitSummary = [
        "remote LSP process exited",
        typeof code === "number" ? `code=${code}` : null,
        signal ? `signal=${signal}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      this.status.lastError = this.recentStderrTail.trim() || exitSummary;
      perfLog("lsp.stream.exit", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        code,
        signal,
        serverCommand: this.status.serverCommand,
        lastError: this.status.lastError,
        stderrTail: trimLogText(this.recentStderrTail.trim()),
        stdoutTail: trimLogText(this.recentStdoutTail.trim()),
      });
    });
    stream.on("close", () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error("remote LSP stream closed"));
      }
      this.pending.clear();
      perfLog("lsp.stream.closed", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        serverCommand: this.status.serverCommand,
        lastError: this.status.lastError,
        stderrTail: trimLogText(this.recentStderrTail.trim()),
        stdoutTail: trimLogText(this.recentStdoutTail.trim()),
      });
      this.resetRuntimeState(this.recentStderrTail.trim() || this.status.lastError || "remote LSP stream closed");
    });
  }

  private reopenKnownDocuments(): void {
    for (const [uri, document] of this.documents.entries()) {
      if (!document.isOpen || !this.stream) {
        continue;
      }
      this.notify("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: document.languageId,
          version: document.version,
          text: document.text,
        },
      });
    }
  }

  private resetRuntimeState(message?: string): void {
    this.releaseSshLease();
    this.cancelIdleDisposal();
    this.status.connected = false;
    this.status.initialized = false;
    this.isInitialized = false;
    this.stream = null;
    this.client = null;
    this.recvBuffer = Buffer.alloc(0);
    this.recentStdoutTail = "";
    this.recentStderrTail = "";
    if (message) {
      this.status.lastError = message;
    }
  }

  private releaseSshLease(): void {
    const lease = this.sshLease;
    this.sshLease = null;
    if (!lease) {
      return;
    }
    void releaseSshLease(this.environment, lease, {
      logLabel: "shared-lsp",
      keepaliveInterval: 1000,
      readyTimeoutMs: 15000,
    });
  }

  private isRecoverableRequestError(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }
    return /stream closed|not available|client closed|transport dropped|socket closed|write after end|econnreset/i.test(
      error.message,
    );
  }

  private async performWithRestart<T>(action: () => Promise<T>): Promise<T> {
    try {
      const result = await action();
      this.scheduleIdleDisposal();
      return result;
    } catch (error) {
      if (!this.isRecoverableRequestError(error)) {
        throw error;
      }
      this.closeTransport(error instanceof Error ? error.message : "remote LSP operation failed");
      this.resetRuntimeState(error instanceof Error ? error.message : "remote LSP operation failed");
      await this.ensureStarted();
      const result = await action();
      this.scheduleIdleDisposal();
      return result;
    }
  }

  private drainMessages(): void {
    while (true) {
      const headerEnd = this.recvBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        return;
      }

      const headerText = this.recvBuffer.slice(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        this.recvBuffer = this.recvBuffer.slice(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(match[1], 10);
      const totalLength = headerEnd + 4 + contentLength;
      if (this.recvBuffer.length < totalLength) {
        return;
      }

      const payloadText = this.recvBuffer.slice(headerEnd + 4, totalLength).toString("utf8");
      this.recvBuffer = this.recvBuffer.slice(totalLength);
      const payload = JSON.parse(payloadText) as JsonRpcResponse | JsonRpcNotification;
      this.handlePayload(payload);
    }
  }

  private handlePayload(payload: JsonRpcResponse | JsonRpcNotification): void {
    if ("method" in payload && "id" in payload) {
      perfLog("lsp.rpc.serverRequest", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        id: payload.id,
        method: payload.method,
        ...summarizeRpcParams(payload.method, payload.params),
      });
      this.handleServerRequest(payload as JsonRpcServerRequest);
      return;
    }

    if ("method" in payload && payload.method === "textDocument/publishDiagnostics") {
      const params = payload.params as PublishDiagnosticsParams | undefined;
      if (params?.uri) {
        this.diagnostics.set(params.uri, params.diagnostics ?? []);
      }
      perfLog("lsp.rpc.publishDiagnostics", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        uri: params?.uri ?? "",
        count: params?.diagnostics?.length ?? 0,
      });
      return;
    }

    if ("method" in payload && payload.method === "window/logMessage") {
      const params = payload.params as { message?: string } | undefined;
      if (params?.message) {
        this.status.lastError = params.message;
      }
      perfLog("lsp.rpc.windowLogMessage", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        message: trimLogText(params?.message ?? ""),
      });
      return;
    }

    if ("method" in payload) {
      perfLog("lsp.rpc.notification", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        method: payload.method,
        ...summarizeRpcParams(payload.method, payload.params),
      });
      return;
    }

    const pending = this.pending.get(payload.id);
    if (!pending) {
      return;
    }
    this.pending.delete(payload.id);
    if (payload.error) {
      perfLog("lsp.rpc.response.error", {
        environmentId: this.environment.id,
        hostAlias: this.environment.hostAlias,
        workspacePath: this.status.workspacePath,
        id: payload.id,
        code: payload.error.code,
        message: payload.error.message,
      });
      pending.reject(new Error(payload.error.message));
      return;
    }
    perfLog("lsp.rpc.response", {
      environmentId: this.environment.id,
      hostAlias: this.environment.hostAlias,
      workspacePath: this.status.workspacePath,
      id: payload.id,
    });
    pending.resolve(payload.result);
  }

  private async request(method: string, params?: unknown): Promise<unknown> {
    if (!this.isStreamWritable()) {
      throw new Error("remote LSP stream is not available");
    }
    const stream = this.stream;
    if (!stream) {
      throw new Error("remote LSP stream is not available");
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    perfLog("lsp.rpc.request", {
      environmentId: this.environment.id,
      hostAlias: this.environment.hostAlias,
      workspacePath: this.status.workspacePath,
      id,
      method,
      ...summarizeRpcParams(method, params),
    });
    stream.write(formatJsonRpcMessage(payload));
    return promise.finally(() => {
      if (this.pending.size === 0) {
        this.scheduleIdleDisposal();
      }
    });
  }

  private async requestWithRestart(method: string, params?: unknown): Promise<unknown> {
    try {
      return await this.request(method, params);
    } catch (error) {
      if (!this.isRecoverableRequestError(error)) {
        throw error;
      }
      this.closeTransport(error instanceof Error ? error.message : "remote LSP request failed");
      this.resetRuntimeState(error instanceof Error ? error.message : "remote LSP request failed");
      await this.ensureStarted();
      return this.request(method, params);
    }
  }

  private notify(method: string, params?: unknown): void {
    if (!this.isStreamWritable()) {
      throw new Error("remote LSP stream is not available");
    }
    const stream = this.stream;
    if (!stream) {
      throw new Error("remote LSP stream is not available");
    }
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    perfLog("lsp.rpc.notify", {
      environmentId: this.environment.id,
      hostAlias: this.environment.hostAlias,
      workspacePath: this.status.workspacePath,
      method,
      ...summarizeRpcParams(method, params),
    });
    stream.write(formatJsonRpcMessage(payload));
  }

  private respond(id: number, result: unknown): void {
    if (!this.isStreamWritable()) {
      throw new Error("remote LSP stream is not available");
    }
    const stream = this.stream;
    if (!stream) {
      throw new Error("remote LSP stream is not available");
    }
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result,
    });
    perfLog("lsp.rpc.respond", {
      environmentId: this.environment.id,
      hostAlias: this.environment.hostAlias,
      workspacePath: this.status.workspacePath,
      id,
      resultPreview: trimLogText(JSON.stringify(result)),
    });
    stream.write(`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`);
  }

  private handleServerRequest(payload: JsonRpcServerRequest): void {
    switch (payload.method) {
      case "workspace/configuration": {
        const params = payload.params as { items?: Array<{ section?: string }> } | undefined;
        const items = params?.items ?? [];
        const result = items.map((item) => {
          if (item.section === "python") {
            return {
              pythonPath: this.environment.preferredPythonPath ?? "python3",
            };
          }
          if (item.section === "python.analysis") {
            return {
              diagnosticMode: "openFilesOnly",
              typeCheckingMode: "basic",
              autoSearchPaths: true,
              useLibraryCodeForTypes: true,
              indexing: false,
            };
          }
          return {};
        });
        this.respond(payload.id, result);
        return;
      }
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "workspace/codeLens/refresh":
      case "workspace/semanticTokens/refresh":
      case "workspace/inlayHint/refresh": {
        this.respond(payload.id, null);
        return;
      }
      default: {
        this.respond(payload.id, null);
      }
    }
  }

  private isStreamWritable(): boolean {
    const stream = this.stream as (ClientChannel & {
      destroyed?: boolean;
      writable?: boolean;
      writableEnded?: boolean;
    }) | null;
    return Boolean(stream && stream.writable !== false && !stream.destroyed && !stream.writableEnded);
  }

  private scheduleIdleDisposal(): void {
    if (!this.isInitialized || this.pending.size > 0) {
      return;
    }
    this.cancelIdleDisposal();
    this.idleTimer = setTimeout(() => {
      this.dispose("remote LSP session idle timeout");
    }, LSP_IDLE_TIMEOUT_MS);
  }

  private cancelIdleDisposal(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private closeTransport(reason: string): void {
    this.cancelIdleDisposal();
    try {
      this.stream?.close();
    } catch (_error) {
      // ignore
    }
    this.releaseSshLease();
    perfLog("lsp.transport.close", {
      environmentId: this.environment.id,
      hostAlias: this.environment.hostAlias,
      workspacePath: this.status.workspacePath,
      reason,
      serverCommand: this.status.serverCommand,
      lastError: this.status.lastError,
      stderrTail: trimLogText(this.recentStderrTail.trim()),
      stdoutTail: trimLogText(this.recentStdoutTail.trim()),
    });
  }
}

export class RemoteLspSessionManager {
  private readonly sessions = new Map<string, RemoteLspSession>();

  getSession(environment: EnvironmentRecord): RemoteLspSession {
    let session = this.sessions.get(environment.id);
    if (!session) {
      session = new RemoteLspSession(environment);
      this.sessions.set(environment.id, session);
    }
    return session;
  }

  getExistingSession(environmentId: string): RemoteLspSession | null {
    return this.sessions.get(environmentId) ?? null;
  }

  findSessionByRemotePath(remotePath: string): RemoteLspSession | null {
    const uri = remotePathToUri(remotePath);
    for (const session of this.sessions.values()) {
      const status = session.getStatus() as { openDocuments?: string[] };
      if (status.openDocuments?.includes(uri)) {
        return session;
      }
    }
    return null;
  }

  findSessionByWorkspacePath(workspacePath: string): RemoteLspSession | null {
    for (const session of this.sessions.values()) {
      const status = session.getStatus() as { workspacePath?: string };
      if (status.workspacePath === workspacePath) {
        return session;
      }
    }
    return null;
  }

  resetSession(environmentId: string, reason = "remote LSP session reset"): boolean {
    const session = this.sessions.get(environmentId);
    if (!session) {
      return false;
    }
    session.dispose(reason);
    this.sessions.delete(environmentId);
    return true;
  }

  dropTransport(environmentId: string, reason = "remote LSP transport dropped"): boolean {
    const session = this.sessions.get(environmentId);
    if (!session) {
      return false;
    }
    session.simulateTransportDrop(reason);
    return true;
  }

  remotePathToUri(remotePath: string): string {
    return remotePathToUri(remotePath);
  }

  uriToRemotePath(uri: string): string {
    return uriToRemotePath(uri);
  }
}

// »ñÈ¡ËùÓÐ»îÔ¾»á»°µÄ ID ÁÐ±í
export function getAllActiveSessionIds(manager: RemoteLspSessionManager): string[] {
  return [...manager["sessions"].keys()];
}

// ÖØÖÃËùÓÐ»á»°
export function resetAllSessions(manager: RemoteLspSessionManager, reason = "all sessions reset"): void {
  for (const envId of manager["sessions"].keys()) {
    manager.resetSession(envId, reason);
  }
}

// »ñÈ¡»á»°Í³¼ÆÐÅÏ¢
export function getSessionStats(manager: RemoteLspSessionManager): {
  count: number;
  connected: number;
  initialized: number;
  withOpenDocuments: number;
} {
  let connected = 0;
  let initialized = 0;
  let withOpenDocuments = 0;

  for (const session of manager["sessions"].values()) {
    const status = session.getStatus() as {
      connected?: boolean;
      initialized?: boolean;
      openDocuments?: string[];
    };
    if (status.connected) connected++;
    if (status.initialized) initialized++;
    if (status.openDocuments && status.openDocuments.length > 0) withOpenDocuments++;
  }

  return {
    count: manager["sessions"].size,
    connected,
    initialized,
    withOpenDocuments,
  };
}

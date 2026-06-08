import express from "express";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dirname as posixDirname, isAbsolute as isAbsolutePosix, normalize as normalizePosix, resolve as resolvePosix } from "node:path/posix";
import {
  DEFAULT_REGISTRY_PATH,
  loadEnvironmentRegistry,
  markEnvironmentUsed,
  mergeImportedProfiles,
  saveEnvironmentRegistry,
  stripImportedPasswords,
} from "./core/environmentRegistry";
import { RemoteLspSessionManager } from "./core/lspSession";
import { probeEnvironment } from "./core/probe";
import { pythonCompletion, pythonDefinition, pythonHover, warmPythonIntel } from "./core/pythonIntel";
import { getRemoteFileMetadata, listRemoteDirectory, readRemoteTextFile, writeRemoteTextFile } from "./core/remoteFs";
import {
  DEFAULT_SESSION_STORE_PATH,
  getEnvironmentSession,
  loadSessionStore,
  setEnvironmentSession,
  setLastSelectedEnvironment,
} from "./core/sessionStore";
import { hasSecret, readSecret, storeSecret } from "./core/secretStore";
import { parseSshConfigFile } from "./core/sshConfig";
import { getPerfLogPath, perfLog } from "./core/perfLog";
import { EnvironmentRecord, EnvironmentSessionState } from "./core/types";
import { detectPythonWorkspaceRoot, extractPythonImportRoots, runRemoteCommand, runRemoteShellCommand } from "./core/remoteWorkspace";

const app = express();
const port = Number.parseInt(process.env.PORT ?? "3060", 10);
const defaultConfigPath = process.env.SSH_CONFIG_PATH ?? "C:\\Users\\YZS\\.ssh\\config_common.txt";
const sftpIdleTimeoutMs = Number.parseInt(process.env.REMOTE_IDE_SFTP_IDLE_TIMEOUT_MS ?? "900000", 10);
const directoryCacheTtlMs = Number.parseInt(process.env.REMOTE_IDE_DIRECTORY_CACHE_TTL_MS ?? "5000", 10);
const LSP_HOVER_TIMEOUT_MS = 5000;
const LSP_DEFINITION_TIMEOUT_MS = 8000;
const LSP_COMPLETION_TIMEOUT_MS = 3500;
const lspSessions = new RemoteLspSessionManager();
const definitionCache = new Map<
  string,
  {
    locations: Array<{ uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }>;
    locationsResolved: Array<{
      uri: string;
      range: { start: { line: number; character: number }; end: { line: number; character: number } };
      path: string;
    }>;
    backend: "jedi" | "pyright";
  }
>();
const DEFINITION_CACHE_LIMIT = 256;
const directoryCache = new Map<
  string,
  {
    fetchedAt: number;
    entries: Awaited<ReturnType<typeof listRemoteDirectory>>;
  }
>();

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timer);
        resolve(value);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && /timed out/i.test(error.message);
}

async function retryOnTimeout<T>(
  factory: () => Promise<T>,
  timeoutMs: number,
  label: string,
  retryDelayMs = 700,
): Promise<T> {
  try {
    return await withTimeout(factory(), timeoutMs, label);
  } catch (error) {
    if (!isTimeoutError(error)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    return withTimeout(factory(), timeoutMs, `${label} retry`);
  }
}

function sanitizeEnvironment<T extends { importedPassword?: string; credentialRef?: string }>(environment: T): T {
  return {
    ...environment,
    credentialRef: undefined,
    importedPassword: "",
  };
}

function contentSignature(content: string | null): string {
  if (!content) {
    return "nocontent";
  }
  return createHash("sha1").update(content).digest("hex");
}

function makeDefinitionCacheKey(
  environmentId: string,
  remotePath: string,
  line: number,
  character: number,
  content: string | null,
): string {
  return `${environmentId}::${remotePath}::${line}::${character}::${contentSignature(content)}`;
}

function rememberDefinitionCache(
  key: string,
  value: {
    locations: Array<{ uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }>;
    locationsResolved: Array<{
      uri: string;
      range: { start: { line: number; character: number }; end: { line: number; character: number } };
      path: string;
    }>;
    backend: "jedi" | "pyright";
  },
): void {
  if (definitionCache.has(key)) {
    definitionCache.delete(key);
  }
  definitionCache.set(key, value);
  while (definitionCache.size > DEFINITION_CACHE_LIMIT) {
    const oldestKey = definitionCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    definitionCache.delete(oldestKey);
  }
}

function defaultLspStatus(workspacePath = ""): Record<string, unknown> {
  return {
    connected: false,
    initialized: false,
    serverCommand: "pyright-langserver --stdio",
    workspacePath,
    lastError: "",
    openDocuments: [],
  };
}

function makeDirectoryCacheKey(environmentId: string, remotePath: string): string {
  return `${environmentId}::${remotePath}`;
}

function getCachedDirectoryEntries(environmentId: string, remotePath: string) {
  const key = makeDirectoryCacheKey(environmentId, remotePath);
  const cached = directoryCache.get(key);
  if (!cached) {
    return null;
  }
  if (Date.now() - cached.fetchedAt > directoryCacheTtlMs) {
    directoryCache.delete(key);
    return null;
  }
  return cached.entries;
}

function setCachedDirectoryEntries(
  environmentId: string,
  remotePath: string,
  entries: Awaited<ReturnType<typeof listRemoteDirectory>>,
): void {
  directoryCache.set(makeDirectoryCacheKey(environmentId, remotePath), {
    fetchedAt: Date.now(),
    entries,
  });
}

function invalidateDirectoryCachePath(environmentId: string, remotePath: string): void {
  const key = makeDirectoryCacheKey(environmentId, remotePath);
  if (directoryCache.delete(key)) {
    perfLog("server.directory.cache.invalidate", {
      environmentId,
      remotePath,
    });
  }
}

function normalizeCommandPath(baseDir: string, maybePath: string): string {
  const trimmed = maybePath.trim();
  if (!trimmed) {
    return baseDir;
  }
  return isAbsolutePosix(trimmed) ? normalizePosix(trimmed) : normalizePosix(resolvePosix(baseDir, trimmed));
}

function inferMutationDirectories(command: string, cwd: string, nextCwd: string): string[] {
  const dirs = new Set<string>([cwd, nextCwd]);
  const trimmed = command.trim();
  const patterns = [
    { regex: /(?:^|[;&|]\s*)(mkdir|touch|rm|rmdir|mv|rename|cp|install)\s+([^\s"'`;|&]+)/g, parentOnly: true },
    { regex: /(?:^|[;&|]\s*)(vim|vi|nano)\s+([^\s"'`;|&]+)/g, parentOnly: true },
    { regex: /(?:^|[;&|]\s*)cat\s+>>?\s*([^\s"'`;|&]+)/g, parentOnly: true },
  ];
  for (const pattern of patterns) {
    for (const match of trimmed.matchAll(pattern.regex)) {
      const rawPath = match[2] ?? match[1];
      if (!rawPath) {
        continue;
      }
      const normalized = normalizeCommandPath(cwd, rawPath);
      dirs.add(pattern.parentOnly ? posixDirname(normalized) : normalized);
    }
  }
  return [...dirs].filter(Boolean);
}

function commandLikelyMutatesFilesystem(command: string): boolean {
  return /(?:^|[;&|]\s*)(mkdir|touch|rm|rmdir|mv|rename|cp|install|vim|vi|nano)\b|cat\s+>>?|echo\s+.+>>?/.test(command);
}

function refreshDirectoryCacheForPath(
  environmentId: string,
  remotePath: string,
  entries: Awaited<ReturnType<typeof listRemoteDirectory>>,
): void {
  setCachedDirectoryEntries(environmentId, remotePath, entries);
  perfLog("server.directory.cache.refresh", {
    environmentId,
    remotePath,
    entryCount: entries.length,
  });
}

function applyNoStore(res: express.Response): void {
  res.set(applyNoStoreHeaders());
}

function applyNoStoreHeaders(): Record<string, string> {
  return {
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0",
    "Surrogate-Control": "no-store",
  };
}

function ensureCredentialRef(record: EnvironmentRecord): string | undefined {
  if (record.credentialRef) {
    return record.credentialRef;
  }
  if (record.authMode === "password") {
    return `${record.id}::password`;
  }
  return undefined;
}

function migrateLegacyRegistrySecrets(): void {
  const current = loadEnvironmentRegistry();
  let changed = false;
  const migrated = current.map((record) => {
    const credentialRef = ensureCredentialRef(record);
    if (record.importedPassword && credentialRef) {
      storeSecret(credentialRef, record.importedPassword);
      changed = true;
      return {
        ...record,
        credentialRef,
        importedPassword: undefined,
        hasSecret: true,
      };
    }
    if (credentialRef && hasSecret(credentialRef) && (!record.hasSecret || record.credentialRef !== credentialRef)) {
      changed = true;
      return {
        ...record,
        credentialRef,
        hasSecret: true,
      };
    }
    return {
      ...record,
      credentialRef,
      importedPassword: undefined,
    };
  });
  if (changed || current.some((item) => item.importedPassword)) {
    saveEnvironmentRegistry(stripImportedPasswords(migrated));
  }
}

function resolveEnvironmentRecord(record: EnvironmentRecord | undefined): EnvironmentRecord | null {
  if (!record) {
    return null;
  }
  const secret = record.credentialRef ? readSecret(record.credentialRef) : "";
  return {
    ...record,
    importedPassword: secret || undefined,
    hasSecret: Boolean(secret) || record.hasSecret,
  };
}

function loadSanitizedEnvironments(): EnvironmentRecord[] {
  return loadEnvironmentRegistry().map((item) =>
    sanitizeEnvironment({
      ...item,
      hasSecret: Boolean(item.credentialRef && hasSecret(item.credentialRef)) || item.hasSecret,
      importedPassword: undefined,
    }),
  );
}

async function resolveProjectEnvironment(
  selected: EnvironmentRecord,
  remotePath: string,
  content?: string,
): Promise<EnvironmentRecord> {
  if (!remotePath.endsWith(".py")) {
    return selected;
  }
  const workspacePath = await detectPythonWorkspaceRoot(
    selected,
    remotePath,
    extractPythonImportRoots(content ?? ""),
  );
  if (!workspacePath || workspacePath === selected.defaultWorkspacePath) {
    return selected;
  }
  return {
    ...selected,
    id: `${selected.id}::workspace::${workspacePath}`,
    defaultWorkspacePath: workspacePath,
  };
}

app.use(express.json());
app.disable("etag");
app.use("/assets", express.static(join(process.cwd(), "src", "ui"), {
  etag: false,
  lastModified: false,
  cacheControl: false,
  setHeaders: (res) => applyNoStore(res),
}));
app.use("/vendor/monaco", express.static(join(process.cwd(), "node_modules", "monaco-editor", "min", "vs"), {
  etag: false,
  lastModified: false,
  cacheControl: false,
  setHeaders: (res) => applyNoStore(res),
}));
migrateLegacyRegistrySecrets();

app.get("/", (_req, res) => {
  res.set(applyNoStoreHeaders());
  res.type("html").send(readFileSync(join(process.cwd(), "src", "ui", "index.html"), "utf8"));
});

app.get("/api/status", (_req, res) => {
  res.json({
    ok: true,
    configPath: defaultConfigPath,
    registryPath: DEFAULT_REGISTRY_PATH,
    sessionStorePath: DEFAULT_SESSION_STORE_PATH,
    perfLogPath: getPerfLogPath(),
    sftpIdleTimeoutMs,
    directoryCacheTtlMs,
    configExists: existsSync(defaultConfigPath),
  });
});

app.post("/api/import", (_req, res) => {
  const imported = parseSshConfigFile(defaultConfigPath);
  const current = loadEnvironmentRegistry();
  const merged = mergeImportedProfiles(current, imported);
  for (const profile of imported) {
    if (profile.importedPassword) {
      const candidate = merged.find((item) => item.hostAlias === profile.hostAlias && item.sourceConfigPath === profile.sourceConfigPath);
      if (candidate?.credentialRef) {
        storeSecret(candidate.credentialRef, profile.importedPassword);
        candidate.hasSecret = true;
      }
    }
  }
  const stripped = stripImportedPasswords(
    merged.map((item) => ({
      ...item,
      importedPassword: undefined,
      hasSecret: Boolean(item.credentialRef && hasSecret(item.credentialRef)) || item.hasSecret,
    })),
  );
  saveEnvironmentRegistry(stripped);
  res.json({
    ok: true,
    count: stripped.length,
    environments: stripped.map((item) => sanitizeEnvironment(item)),
  });
});

app.get("/api/environments", (_req, res) => {
  res.json(loadSanitizedEnvironments());
});

app.get("/api/sessions", (_req, res) => {
  res.json({
    ok: true,
    ...loadSessionStore(),
  });
});

app.post("/api/client-log", (req, res) => {
  const event = typeof req.body?.event === "string" ? req.body.event : "";
  const payload =
    req.body?.payload && typeof req.body.payload === "object" && !Array.isArray(req.body.payload)
      ? (req.body.payload as Record<string, unknown>)
      : {};
  if (!event) {
    res.status(400).json({ ok: false, message: "event is required" });
    return;
  }
  perfLog(`client.${event}`, payload);
  res.json({ ok: true });
});

app.post("/api/environments/:id/select", (req, res) => {
  const targetId = req.params.id;
  const environments = loadEnvironmentRegistry();
  const next = markEnvironmentUsed(environments, targetId);
  saveEnvironmentRegistry(next);
  setLastSelectedEnvironment(targetId);
  const selected = next.find((item) => item.id === targetId);
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }
  const hydratedSelected = resolveEnvironmentRecord(selected);
  res.json({
    ok: true,
    selected: sanitizeEnvironment({
      ...selected,
      hasSecret: Boolean(selected.credentialRef && hasSecret(selected.credentialRef)) || selected.hasSecret,
    }),
  });
  if (hydratedSelected) {
    void warmPythonIntel(hydratedSelected).catch(() => {
      // Background warmup is opportunistic; the real request path still handles failures.
    });
  }
});

app.get("/api/environments/:id/session", (req, res) => {
  const targetId = req.params.id;
  const session = getEnvironmentSession(targetId);
  res.json({
    ok: true,
    environmentId: targetId,
    session,
  });
});

app.put("/api/environments/:id/session", (req, res) => {
  const targetId = req.params.id;
  const session = req.body?.session as EnvironmentSessionState | undefined;
  if (!session || !Array.isArray(session.openTabs) || typeof session.cursorPositions !== "object") {
    res.status(400).json({ ok: false, message: "valid session payload is required" });
    return;
  }
  const payload = setEnvironmentSession(targetId, {
    currentPath: session.currentPath ?? null,
    openTabs: session.openTabs,
    currentFilePath: session.currentFilePath ?? null,
    cursorPositions: session.cursorPositions ?? {},
  });
  if (payload.lastSelectedId !== targetId) {
    setLastSelectedEnvironment(targetId);
  }
  res.json({
    ok: true,
    environmentId: targetId,
    session: payload.sessions[targetId],
  });
});

app.get("/api/environments/:id/probe", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }
  const probe = await probeEnvironment(selected);
  res.json(probe);
});

app.get("/api/environments/:id/files", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath =
    typeof req.query.path === "string" && req.query.path
      ? req.query.path
      : selected.defaultWorkspacePath;

  if (!remotePath) {
    res.status(400).json({ ok: false, message: "workspace path is missing" });
    return;
  }

  try {
    const startedAt = Date.now();
    const cachedEntries = getCachedDirectoryEntries(selected.id, remotePath);
    if (cachedEntries) {
      perfLog("server.directory.cache.hit", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        entryCount: cachedEntries.length,
      });
      res.json({
        ok: true,
        path: remotePath,
        entries: cachedEntries,
        cached: true,
      });
      return;
    }
    perfLog("server.directory.cache.miss", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
    });
    const entries = await listRemoteDirectory(selected, remotePath);
    setCachedDirectoryEntries(selected.id, remotePath, entries);
    perfLog("server.directory.list", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      entryCount: entries.length,
      elapsedMs: Date.now() - startedAt,
    });
    res.json({
      ok: true,
      path: remotePath,
      entries,
    });
  } catch (error) {
    perfLog("server.directory.list.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "directory listing failed",
    });
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "directory listing failed",
    });
  }
});

app.get("/api/environments/:id/file", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const startedAt = Date.now();
    const file = await readRemoteTextFile(selected, remotePath);
    perfLog("server.file.read", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      size: file.metadata.size,
      elapsedMs: Date.now() - startedAt,
    });
    res.json({
      ok: true,
      file,
    });
  } catch (error) {
    perfLog("server.file.read.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "file read failed",
    });
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "file read failed",
    });
  }
});

app.put("/api/environments/:id/file", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : null;
  const expectedModifiedTimeMs =
    typeof req.body?.expectedModifiedTimeMs === "number" ? req.body.expectedModifiedTimeMs : null;
  const force = Boolean(req.body?.force);
  if (!remotePath || content === null) {
    res.status(400).json({ ok: false, message: "path and content are required" });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content);
    const currentMetadata = await getRemoteFileMetadata(envForFile, remotePath);
    if (
      !force &&
      expectedModifiedTimeMs !== null &&
      currentMetadata.modifiedTimeMs !== undefined &&
      currentMetadata.modifiedTimeMs !== expectedModifiedTimeMs
    ) {
      const currentFile = await readRemoteTextFile(envForFile, remotePath);
      res.status(409).json({
        ok: false,
        code: "conflict",
        message: "remote file changed since it was opened locally",
        currentFile,
      });
      return;
    }
    const result = await writeRemoteTextFile(envForFile, remotePath, content);
    const session = lspSessions.getSession(envForFile);
    await session.changeDocument(remotePath, content);
    await session.saveDocument(remotePath);
    res.json({
      ok: true,
      result,
      diagnostics: session.getDiagnostics(remotePath),
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "file write failed",
    });
  }
});

app.post("/api/environments/:id/lsp/bootstrap", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  try {
    const session = lspSessions.getSession(selected);
    await session.ensureStarted();
    res.json({
      ok: true,
      status: session.getStatus(),
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to bootstrap LSP",
    });
  }
});

app.get("/api/environments/:id/lsp/status", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.query.path === "string" ? req.query.path : "";
  const workspacePathHint = typeof req.query.workspacePath === "string" ? req.query.workspacePath : "";

  try {
    let envForFile = selected;
    if (workspacePathHint) {
      envForFile = {
        ...selected,
        id: `${selected.id}::workspace::${workspacePathHint}`,
        defaultWorkspacePath: workspacePathHint,
      };
    } else if (remotePath) {
      envForFile = await resolveProjectEnvironment(selected, remotePath);
    }

    const existing =
      lspSessions.getExistingSession(envForFile.id) ??
      (remotePath ? lspSessions.findSessionByRemotePath(remotePath) : null) ??
      (envForFile.defaultWorkspacePath ? lspSessions.findSessionByWorkspacePath(envForFile.defaultWorkspacePath) : null);
    res.json({
      ok: true,
      status: existing ? existing.getStatus() : defaultLspStatus(envForFile.defaultWorkspacePath ?? ""),
      diagnostics: remotePath && existing ? existing.getDiagnostics(remotePath) : [],
      environmentId: envForFile.id,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to fetch lsp status",
    });
  }
});

app.post("/api/environments/:id/lsp/reset", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const workspacePathHint = typeof req.body?.workspacePath === "string" ? req.body.workspacePath : "";

  try {
    let envForFile = selected;
    if (workspacePathHint) {
      envForFile = {
        ...selected,
        id: `${selected.id}::workspace::${workspacePathHint}`,
        defaultWorkspacePath: workspacePathHint,
      };
    } else if (remotePath) {
      envForFile = await resolveProjectEnvironment(selected, remotePath);
    }

    const reset =
      lspSessions.resetSession(envForFile.id, "manual reset requested") ||
      (remotePath
        ? (() => {
            const byPath = lspSessions.findSessionByRemotePath(remotePath);
            const status = byPath?.getStatus() as { workspacePath?: string } | undefined;
            if (byPath && status?.workspacePath) {
              return lspSessions.resetSession(
                `${selected.id}::workspace::${status.workspacePath}`,
                "manual reset requested",
              );
            }
            return false;
          })()
        : false) ||
      (envForFile.defaultWorkspacePath
        ? lspSessions.resetSession(
            `${selected.id}::workspace::${envForFile.defaultWorkspacePath}`,
            "manual reset requested",
          )
        : false) ||
      lspSessions.resetSession(selected.id, "manual reset requested");

    res.json({
      ok: true,
      reset,
      environmentId: envForFile.id,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to reset lsp session",
    });
  }
});

app.post("/api/environments/:id/lsp/disconnect", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const workspacePathHint = typeof req.body?.workspacePath === "string" ? req.body.workspacePath : "";

  try {
    let envForFile = selected;
    if (workspacePathHint) {
      envForFile = {
        ...selected,
        id: `${selected.id}::workspace::${workspacePathHint}`,
        defaultWorkspacePath: workspacePathHint,
      };
    } else if (remotePath) {
      envForFile = await resolveProjectEnvironment(selected, remotePath);
    }

    const disconnected =
      lspSessions.dropTransport(envForFile.id, "manual transport drop requested") ||
      (remotePath
        ? (() => {
            const byPath = lspSessions.findSessionByRemotePath(remotePath);
            const status = byPath?.getStatus() as { workspacePath?: string } | undefined;
            if (byPath && status?.workspacePath) {
              return lspSessions.dropTransport(
                `${selected.id}::workspace::${status.workspacePath}`,
                "manual transport drop requested",
              );
            }
            return false;
          })()
        : false) ||
      (envForFile.defaultWorkspacePath
        ? lspSessions.dropTransport(
            `${selected.id}::workspace::${envForFile.defaultWorkspacePath}`,
            "manual transport drop requested",
          )
        : false) ||
      lspSessions.dropTransport(selected.id, "manual transport drop requested");

    res.json({
      ok: true,
      disconnected,
      environmentId: envForFile.id,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to drop lsp transport",
    });
  }
});

app.post("/api/environments/:id/lsp/open", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : "";
  const languageId = typeof req.body?.languageId === "string" ? req.body.languageId : "python";
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content);
    const session = lspSessions.getSession(envForFile);
    await session.openDocument(remotePath, content, languageId);
    perfLog("server.lsp.open", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      languageId,
      contentLength: content.length,
      elapsedMs: Date.now() - startedAt,
    });
    res.json({
      ok: true,
      diagnostics: session.getDiagnostics(remotePath),
      status: session.getStatus(),
    });
    if (languageId === "python" || remotePath.endsWith(".py")) {
      void warmPythonIntel(envForFile).catch(() => {
        // Background warmup is opportunistic; the interactive request path handles failures.
      });
    }
  } catch (error) {
    perfLog("server.lsp.open.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      languageId,
      message: error instanceof Error ? error.message : "failed to open document in LSP",
    });
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to open document in LSP",
    });
  }
});

app.post("/api/environments/:id/lsp/change", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : "";
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content);
    const session = lspSessions.getSession(envForFile);
    await session.changeDocument(remotePath, content);
    res.json({
      ok: true,
      diagnostics: session.getDiagnostics(remotePath),
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to sync document change",
    });
  }
});

app.get("/api/environments/:id/lsp/diagnostics", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.query.path === "string" ? req.query.path : "";
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath);
    const session = lspSessions.getSession(envForFile);
    await session.ensureStarted();
    res.json({
      ok: true,
      diagnostics: session.getDiagnostics(remotePath),
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to fetch diagnostics",
    });
  }
});

app.post("/api/environments/:id/lsp/hover", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : null;
  const line = Number.isInteger(req.body?.line) ? req.body.line : 0;
  const character = Number.isInteger(req.body?.character) ? req.body.character : 0;
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    const session = lspSessions.getSession(envForFile);
    const hover = await retryOnTimeout(
      () => session.hover(remotePath, { line, character }),
      LSP_HOVER_TIMEOUT_MS,
      "LSP hover",
    );
    res.json({ ok: true, hover, backend: "pyright" });
  } catch (error) {
    try {
      const fileContent = content ?? (await readRemoteTextFile(selected, remotePath)).content;
      const hover = await pythonHover(selected, remotePath, fileContent, { line, character });
      res.json({
        ok: true,
        hover,
        backend: "jedi",
      });
    } catch (fallbackError) {
      res.status(500).json({
        ok: false,
        message:
          fallbackError instanceof Error ? fallbackError.message : String(error ?? "hover request failed"),
      });
    }
  }
});

app.post("/api/environments/:id/lsp/definition", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : null;
  const line = Number.isInteger(req.body?.line) ? req.body.line : 0;
  const character = Number.isInteger(req.body?.character) ? req.body.character : 0;
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  const definitionCacheKey = makeDefinitionCacheKey(req.params.id, remotePath, line, character, content);
  const cachedDefinition = definitionCache.get(definitionCacheKey);
  if (cachedDefinition) {
    rememberDefinitionCache(definitionCacheKey, cachedDefinition);
    res.json({
      ok: true,
      ...cachedDefinition,
      cached: true,
    });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    const fileContent = content ?? (await readRemoteTextFile(envForFile, remotePath)).content;
    const fastLocations = await pythonDefinition(envForFile, remotePath, fileContent, { line, character });
    if (fastLocations.length) {
      const payload = {
        ok: true,
        locations: fastLocations,
        locationsResolved: fastLocations.map((location) => ({
          ...location,
          path: lspSessions.uriToRemotePath(location.uri),
        })),
        backend: "jedi",
      } as const;
      rememberDefinitionCache(definitionCacheKey, {
        locations: payload.locations,
        locationsResolved: payload.locationsResolved,
        backend: payload.backend,
      });
      res.json(payload);
      return;
    }
    const session = lspSessions.getSession(envForFile);
    const locations = await retryOnTimeout(
      () => session.definition(remotePath, { line, character }),
      LSP_DEFINITION_TIMEOUT_MS,
      "LSP definition",
    );
    const payload = {
      ok: true,
      locations,
      locationsResolved: locations.map((location) => ({
        ...location,
        path: lspSessions.uriToRemotePath(location.uri),
      })),
      backend: "pyright",
    } as const;
    rememberDefinitionCache(definitionCacheKey, {
      locations: payload.locations,
      locationsResolved: payload.locationsResolved,
      backend: payload.backend,
    });
    res.json(payload);
  } catch (error) {
    try {
      const fileContent = content ?? (await readRemoteTextFile(selected, remotePath)).content;
      const locations = await pythonDefinition(selected, remotePath, fileContent, { line, character });
      const payload = {
        ok: true,
        locations,
        locationsResolved: locations.map((location) => ({
          ...location,
          path: lspSessions.uriToRemotePath(location.uri),
        })),
        backend: "jedi",
      } as const;
      rememberDefinitionCache(definitionCacheKey, {
        locations: payload.locations,
        locationsResolved: payload.locationsResolved,
        backend: payload.backend,
      });
      res.json(payload);
    } catch (fallbackError) {
      res.status(500).json({
        ok: false,
        message:
          fallbackError instanceof Error ? fallbackError.message : String(error ?? "definition request failed"),
      });
    }
  }
});

app.post("/api/environments/:id/lsp/completion", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
  const content = typeof req.body?.content === "string" ? req.body.content : null;
  const line = Number.isInteger(req.body?.line) ? req.body.line : 0;
  const character = Number.isInteger(req.body?.character) ? req.body.character : 0;
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    const session = lspSessions.getSession(envForFile);
    const items = await retryOnTimeout(
      () => session.completion(remotePath, { line, character }),
      LSP_COMPLETION_TIMEOUT_MS,
      "LSP completion",
    );
    res.json({
      ok: true,
      items,
      backend: "pyright",
    });
  } catch (error) {
    try {
      const fileContent = content ?? (await readRemoteTextFile(selected, remotePath)).content;
      const items = await pythonCompletion(selected, remotePath, fileContent, { line, character });
      res.json({
        ok: true,
        items,
        backend: "jedi",
      });
    } catch (fallbackError) {
      res.status(500).json({
        ok: false,
        message:
          fallbackError instanceof Error ? fallbackError.message : String(error ?? "completion request failed"),
      });
    }
  }
  });

  app.post("/api/environments/:id/terminal/exec", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const command = typeof req.body?.command === "string" ? req.body.command : "";
    const cwd = typeof req.body?.cwd === "string" ? req.body.cwd : selected.defaultWorkspacePath || "/";
    if (!command) {
      res.status(400).json({ ok: false, message: "command is required" });
      return;
    }

    const startedAt = Date.now();
    try {
      const result = await runRemoteShellCommand(selected, command, cwd);
      const mutates = commandLikelyMutatesFilesystem(command);
      const refreshDirectories = mutates ? inferMutationDirectories(command, cwd, result.cwd) : [];
      if (mutates) {
        for (const path of refreshDirectories) {
          try {
            const entries = await listRemoteDirectory(selected, path);
            refreshDirectoryCacheForPath(selected.id, path, entries);
          } catch {
            invalidateDirectoryCachePath(selected.id, path);
          }
        }
      }
      perfLog("server.terminal.exec", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        cwd,
        nextCwd: result.cwd,
        exitCode: result.exitCode,
        mutates,
        refreshDirectories,
        elapsedMs: Date.now() - startedAt,
        command,
      });
      res.json({
        ok: true,
        output: result.output,
        cwd: result.cwd,
        exitCode: result.exitCode,
        mutates,
        refreshDirectories,
      });
    } catch (error) {
      perfLog("server.terminal.exec.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        cwd,
        command,
        elapsedMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : "terminal command execution failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal command execution failed",
      });
    }
  });

  app.post("/api/environments/:id/exec", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const command = typeof req.body?.command === "string" ? req.body.command : "";
    if (!command) {
      res.status(400).json({ ok: false, message: "command is required" });
      return;
    }

    try {
      const output = await runRemoteCommand(selected, command);
      res.json({
        ok: true,
        output,
      });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "command execution failed",
      });
    }
  });

  app.listen(port, () => {
    console.log(`Remote IDE prototype listening on http://localhost:${port}`);
  });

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
import { RemoteLspSessionManager, getAllActiveSessionIds, getSessionStats } from "./core/lspSession";
import { probeEnvironment, invalidateProbeCache, clearProbeCache, probeEnvironmentForce } from "./core/probe";
import { pythonCompletion, pythonDefinition, pythonHover, warmPythonIntel } from "./core/pythonIntel";
import { getRemoteFileMetadata, listRemoteDirectory, readRemoteTextFile, writeRemoteTextFile, deleteRemoteFile, deleteRemoteDirectory, createRemoteDirectory, remotePathExists } from "./core/remoteFs";
import {
  DEFAULT_SESSION_STORE_PATH,
  getEnvironmentSession,
  loadSessionStore,
  setEnvironmentSession,
  setLastSelectedEnvironment,
  clearAllSessions,
} from "./core/sessionStore";
import { hasSecret, readSecret, storeSecret } from "./core/secretStore";
import { parseSshConfigFile, validateSshConfigPath, getHostFromSshConfig, listHostAliases } from "./core/sshConfig";
import { getPerfLogPath, perfLog, clearPerfLog, getRecentPerfLog } from "./core/perfLog";
import { EnvironmentRecord, EnvironmentSessionState } from "./core/types";
import { detectPythonWorkspaceRoot, extractPythonImportRoots, runRemoteCommand, runRemoteShellCommand } from "./core/remoteWorkspace";

const app = express();
const port = Number.parseInt(process.env.PORT ?? "3060", 10);
const defaultConfigPath = process.env.SSH_CONFIG_PATH ?? "C:\\Users\\YZS\\.ssh\\config_common.txt";
const sftpIdleTimeoutMs = Number.parseInt(process.env.REMOTE_IDE_SFTP_IDLE_TIMEOUT_MS ?? "900000", 10);
const directoryCacheTtlMs = Number.parseInt(process.env.REMOTE_IDE_DIRECTORY_CACHE_TTL_MS ?? "5000", 10);
const smallDirectoryPrefetchThreshold = Number.parseInt(
  process.env.REMOTE_IDE_SMALL_DIRECTORY_PREFETCH_THRESHOLD ?? "100",
  10,
);
const childDirectoryProbeLimit = Number.parseInt(
  process.env.REMOTE_IDE_CHILD_DIRECTORY_PROBE_LIMIT ?? String(smallDirectoryPrefetchThreshold + 1),
  10,
);
const childDirectoryPrefetchConcurrency = Number.parseInt(
  process.env.REMOTE_IDE_CHILD_DIRECTORY_PREFETCH_CONCURRENCY ?? "4",
  10,
);
const childDirectoryProbeBudget = Number.parseInt(
  process.env.REMOTE_IDE_CHILD_DIRECTORY_PROBE_BUDGET ?? "4",
  10,
);
const childDirectoryPrefetchCandidateLimit = Number.parseInt(
  process.env.REMOTE_IDE_CHILD_DIRECTORY_PREFETCH_CANDIDATE_LIMIT ?? "4",
  10,
);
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

// 获取 definition cache 统计信息
function getDefinitionCacheStats(): { size: number; limit: number } {
  return {
    size: definitionCache.size,
    limit: DEFINITION_CACHE_LIMIT,
  };
}

// 清除 definition cache
function clearDefinitionCache(): number {
  const size = definitionCache.size;
  definitionCache.clear();
  return size;
}

// 获取 definition cache 中所有 key 的前缀（用于调试）
function getDefinitionCacheKeys(limit = 50): string[] {
  const keys = [...definitionCache.keys()];
  return keys.slice(0, limit);
}


const DEFINITION_CACHE_LIMIT = 256;
const directoryCache = new Map<
  string,
  {
    fetchedAt: number;
    entries: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"];
    childDirCountsComplete: boolean;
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
  return cached;
}

function setCachedDirectoryEntries(
  environmentId: string,
  remotePath: string,
  entries: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"],
  childDirCountsComplete = true,
): void {
  directoryCache.set(makeDirectoryCacheKey(environmentId, remotePath), {
    fetchedAt: Date.now(),
    entries,
    childDirCountsComplete,
  });
}


// 获取 directory cache 统计信息
function getDirectoryCacheStats(): { size: number; ttlMs: number } {
  return {
    size: directoryCache.size,
    ttlMs: directoryCacheTtlMs,
  };
}

// 清除所有 directory cache
function clearDirectoryCache(): number {
  const size = directoryCache.size;
  directoryCache.clear();
  return size;
}

// 按环境 ID 清除 directory cache
function clearDirectoryCacheByEnvironment(environmentId: string): number {
  let cleared = 0;
  for (const key of directoryCache.keys()) {
    if (key.startsWith(environmentId + '::')) {
      directoryCache.delete(key);
      cleared++;
    }
  }
  return cleared;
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
  entries: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"],
): void {
  setCachedDirectoryEntries(environmentId, remotePath, entries, true);
  perfLog("server.directory.cache.refresh", {
    environmentId,
    remotePath,
    entryCount: entries.length,
  });
}

const directoryPrefetchInflight = new Map<string, Promise<void>>();

function summarizePrefetchCandidate(
  entry: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"][number],
) {
  return {
    path: entry.path,
    childEntryCount: entry.childEntryCount ?? null,
  };
}

async function prefetchSmallChildDirectories(
  environment: EnvironmentRecord,
  parentPath: string,
  entries: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"],
): Promise<void> {
  const candidates = entries
    .filter(
      (entry) =>
        entry.isDirectory &&
        typeof entry.childEntryCount === "number" &&
        entry.childEntryCount >= 0 &&
        entry.childEntryCount < smallDirectoryPrefetchThreshold,
    )
    .sort((a, b) => (a.childEntryCount ?? Number.MAX_SAFE_INTEGER) - (b.childEntryCount ?? Number.MAX_SAFE_INTEGER))
    .slice(0, Math.max(0, childDirectoryPrefetchCandidateLimit));
  if (!candidates.length) {
    return;
  }

  perfLog("server.directory.prefetch.requested", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    parentPath,
    candidateCount: candidates.length,
    candidateLimit: childDirectoryPrefetchCandidateLimit,
    threshold: smallDirectoryPrefetchThreshold,
    concurrency: childDirectoryPrefetchConcurrency,
    candidates: candidates.map(summarizePrefetchCandidate),
  });

  const queue = [...candidates];
  const workerCount = Math.max(1, Math.min(childDirectoryPrefetchConcurrency, queue.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const next = queue.shift();
        if (!next) {
          return;
        }
        const cacheKey = makeDirectoryCacheKey(environment.id, next.path);
        if (directoryPrefetchInflight.has(cacheKey) || getCachedDirectoryEntries(environment.id, next.path)) {
          continue;
        }
        const task = (async () => {
          const startedAt = Date.now();
          try {
            const childListing = await listRemoteDirectory(environment, next.path, {
              includeFileSizes: false,
              includeChildDirCounts: false,
            });
            setCachedDirectoryEntries(environment.id, next.path, childListing.entries, childListing.childDirCountsComplete);
            perfLog("server.directory.prefetch.complete", {
              environmentId: environment.id,
              hostAlias: environment.hostAlias,
              parentPath,
              remotePath: next.path,
              entryCount: childListing.entries.length,
              elapsedMs: Date.now() - startedAt,
            });
          } catch (error) {
            perfLog("server.directory.prefetch.error", {
              environmentId: environment.id,
              hostAlias: environment.hostAlias,
              parentPath,
              remotePath: next.path,
              elapsedMs: Date.now() - startedAt,
              message: error instanceof Error ? error.message : String(error),
            });
          } finally {
            directoryPrefetchInflight.delete(cacheKey);
          }
        })();
        directoryPrefetchInflight.set(cacheKey, task);
        await task;
      }
    }),
  );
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


// 验证环境 ID 格式
function isValidEnvironmentId(id: string): boolean {
  if (!id || typeof id !== 'string') return false;
  return id.includes('::');
}

// 验证远程路径格式

// 安全的对象合并

// 验证远程路径格式
function isValidRemotePath(path: string): boolean {
  if (!path || typeof path !== 'string') return false;
  return path.startsWith('/');
}

function matchesPattern(str: string, pattern: string): boolean {
  try {
    return new RegExp(pattern).test(str);
  } catch {
    return false;
  }
}

// 安全地调用函数并捕获错误

// 检查字符串是否以某前缀开始（安全）
function startsWith(str: string, prefix: string): boolean {
  return typeof str === "string" && str.startsWith(prefix);
}

// 检查字符串是否以某后缀结束（安全）
function endsWith(str: string, suffix: string): boolean {
  return typeof str === "string" && str.endsWith(suffix);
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



// CORS 中间件
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.sendStatus(200);
    return;
  }
  next();
});


// 请求日志中间件
app.use((req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const elapsed = Date.now() - start;
    if (elapsed > 100 || req.path.startsWith("/api/")) {
      perfLog("server.request", {
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        elapsed,
      });
    }
  });
  next();
});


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
  perfLog("server.probe.requested", {
    environmentId: selected.id,
    hostAlias: selected.hostAlias,
    hostName: selected.hostName,
    port: selected.port,
    user: selected.user,
  });
  try {
    const probe = await probeEnvironment(selected);
    perfLog("server.probe.result", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      sshMessage: probe.ssh?.message ?? "",
      sshOk: probe.ssh?.ok ?? null,
      tcpMessage: probe.tcp.message,
      tcpOk: probe.tcp.ok,
    });
    res.json(probe);
  } catch (error) {
    perfLog("server.probe.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      message: error instanceof Error ? error.message : "probe failed",
    });
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "probe failed",
    });
  }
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
        entryCount: cachedEntries.entries.length,
        childDirCountsComplete: cachedEntries.childDirCountsComplete,
      });
      res.json({
        ok: true,
        path: remotePath,
        entries: cachedEntries.entries,
        childDirCountsComplete: cachedEntries.childDirCountsComplete,
        cached: true,
      });
      return;
    }
    perfLog("server.directory.cache.miss", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
    });
    const listing = await listRemoteDirectory(selected, remotePath, {
      includeFileSizes: false,
      includeChildDirCounts: true,
      childDirCountLimit: childDirectoryProbeLimit,
      maxChildDirCountProbes: childDirectoryProbeBudget,
    });
    setCachedDirectoryEntries(selected.id, remotePath, listing.entries, listing.childDirCountsComplete);
    perfLog("server.directory.list", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      entryCount: listing.entries.length,
      elapsedMs: Date.now() - startedAt,
      includeFileSizes: false,
      includeChildDirCounts: true,
      maxChildDirCountProbes: childDirectoryProbeBudget,
      childDirCountsComplete: listing.childDirCountsComplete,
    });
    res.json({
      ok: true,
      path: remotePath,
      entries: listing.entries,
      childDirCountsComplete: listing.childDirCountsComplete,
    });
    void prefetchSmallChildDirectories(selected, remotePath, listing.entries);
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

    const session = lspSessions.getSession(envForFile);
    await session.ensureStarted();
    res.json({
      ok: true,
      status: session.getStatus(),
      environmentId: envForFile.id,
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
  perfLog("server.terminal.exec.requested", {
    environmentId: selected.id,
    hostAlias: selected.hostAlias,
    cwd,
    command,
  });
  try {
    const result = await runRemoteShellCommand(selected, command, cwd);
      const mutates = commandLikelyMutatesFilesystem(command);
      const refreshDirectories = mutates ? inferMutationDirectories(command, cwd, result.cwd) : [];
      if (mutates) {
        for (const path of refreshDirectories) {
          try {
            const listing = await listRemoteDirectory(selected, path);
            refreshDirectoryCacheForPath(selected.id, path, listing.entries);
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
  // 文件删除 API
  app.delete("/api/environments/:id/file", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const remotePath = typeof req.query?.path === "string" ? req.query.path : "";
    if (!remotePath) {
      res.status(400).json({ ok: false, message: "file path is required" });
      return;
    }

    try {
      await deleteRemoteFile(selected, remotePath);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "file deletion failed",
      });
    }
  });

  // 目录删除 API
  app.delete("/api/environments/:id/directory", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const remotePath = typeof req.query?.path === "string" ? req.query.path : "";
    if (!remotePath) {
      res.status(400).json({ ok: false, message: "directory path is required" });
      return;
    }

    try {
      await deleteRemoteDirectory(selected, remotePath);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "directory deletion failed",
      });
    }
  });

  // 目录创建 API
  app.post("/api/environments/:id/directory", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const remotePath = typeof req.body?.path === "string" ? req.body.path : "";
    if (!remotePath) {
      res.status(400).json({ ok: false, message: "directory path is required" });
      return;
    }

    try {
      await createRemoteDirectory(selected, remotePath);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "directory creation failed",
      });
    }
  });

  // 路径存在性检查 API
  app.get("/api/environments/:id/exists", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    const remotePath = typeof req.query?.path === "string" ? req.query.path : "";
    if (!remotePath) {
      res.status(400).json({ ok: false, message: "path is required" });
      return;
    }

    try {
      const exists = await remotePathExists(selected, remotePath);
      res.json({ ok: true, exists });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "path existence check failed",
      });
    }
  });
  // 探针缓存管理 API
  app.post("/api/environments/:id/probe/invalidate", (req, res) => {
    const selected = loadEnvironmentRegistry().find((item) => item.id === req.params.id);
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const result = invalidateProbeCache(selected);
    res.json({ ok: true, invalidated: result });
  });

  app.post("/api/probe/cache/clear", (_req, res) => {
    clearProbeCache();
    res.json({ ok: true, message: "probe cache cleared" });
  });

  app.get("/api/probe/cache/status", (_req, res) => {
    const status = {
      size: 0,
      keys: [] as string[],
    };
    res.json({ ok: true, ...status });
  });

  // 性能日志管理 API
  app.get("/api/perf/log", (req, res) => {
    const limit = Number.parseInt(req.query?.limit as string, 10) || 100;
    const entries = getRecentPerfLog(limit);
    res.json({ ok: true, entries });
  });

  app.post("/api/perf/log/clear", (_req, res) => {
    clearPerfLog();
    res.json({ ok: true, message: "perf log cleared" });
  });

  app.get("/api/perf/log/path", (_req, res) => {
    res.json({ ok: true, path: getPerfLogPath() });
  });

  // SSH 配置验证 API
  app.post("/api/ssh-config/validate", (req, res) => {
    const path = typeof req.body?.path === "string" ? req.body.path : "";
    if (!path) {
      res.status(400).json({ ok: false, message: "config path is required" });
      return;
    }
    const result = validateSshConfigPath(path);
    res.json(result);
  });

  app.get("/api/ssh-config/hosts", (req, res) => {
    const path = typeof req.query?.path === "string" ? req.query.path : defaultConfigPath;
    if (!path) {
      res.status(400).json({ ok: false, message: "config path is required" });
      return;
    }
    try {
      const aliases = listHostAliases(path);
      res.json({ ok: true, aliases });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "failed to list hosts",
      });
    }
  });

  app.get("/api/ssh-config/host/:alias", (req, res) => {
    const path = typeof req.query?.path === "string" ? req.query.path : defaultConfigPath;
    const alias = req.params.alias;
    if (!path || !alias) {
      res.status(400).json({ ok: false, message: "config path and host alias are required" });
      return;
    }
    try {
      const host = getHostFromSshConfig(path, alias);
      if (!host) {
        res.status(404).json({ ok: false, message: `host not found: ${alias}` });
        return;
      }
      res.json({ ok: true, host });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "failed to get host",
      });
    }
  });

  // 强制探针 API
  app.get("/api/environments/:id/probe/force", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    try {
      const probeResult = await probeEnvironmentForce(selected);
      res.json({
        ok: true,
        probe: probeResult,
      });
    } catch (error) {
      perfLog("server.probe.force.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        message: error instanceof Error ? error.message : "probe failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "probe failed",
      });
    }
  });
  // LSP 会话统计 API
  app.get("/api/lsp/stats", (_req, res) => {
    const stats = getSessionStats(lspSessions);
    res.json({ ok: true, stats });
  });

  // LSP 所有会话 ID 列表
  app.get("/api/lsp/sessions", (_req, res) => {
    const ids = getAllActiveSessionIds(lspSessions);
    res.json({ ok: true, ids });
  });
  // Definition cache 管理 API
  app.get("/api/cache/definition/stats", (_req, res) => {
    const stats = getDefinitionCacheStats();
    res.json({ ok: true, stats });
  });

  app.post("/api/cache/definition/clear", (_req, res) => {
    const cleared = clearDefinitionCache();
    res.json({ ok: true, cleared });
  });

  app.get("/api/cache/definition/keys", (req, res) => {
    const limit = Number.parseInt(req.query?.limit as string, 10) || 50;
    const keys = getDefinitionCacheKeys(limit);
    res.json({ ok: true, keys });
  });
  // Directory cache 管理 API
  app.get("/api/cache/directory/stats", (_req, res) => {
    const stats = getDirectoryCacheStats();
    res.json({ ok: true, stats });
  });

  app.post("/api/cache/directory/clear", (_req, res) => {
    const cleared = clearDirectoryCache();
    res.json({ ok: true, cleared });
  });

  app.post("/api/environments/:id/cache/directory/clear", (req, res) => {
    const selected = loadEnvironmentRegistry().find((item) => item.id === req.params.id);
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const cleared = clearDirectoryCacheByEnvironment(selected.id);
    res.json({ ok: true, cleared });
  });
  // 健康检查端点
  app.get("/api/health", (_req, res) => {
    const uptime = process.uptime();
    const memoryUsage = process.memoryUsage();
    const cpuUsage = process.cpuUsage();
    res.json({
      ok: true,
      status: "healthy",
      uptime: Math.floor(uptime),
      memory: {
        rss: memoryUsage.rss,
        heapTotal: memoryUsage.heapTotal,
        heapUsed: memoryUsage.heapUsed,
        external: memoryUsage.external,
      },
      cpu: {
        user: cpuUsage.user,
        system: cpuUsage.system,
      },
    });
  });

  // 服务器版本端点
  app.get("/api/version", (_req, res) => {
    res.json({
      ok: true,
      version: "0.1.0",
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    });
  });

  // 服务器统计信息端点
  app.get("/api/server/stats", (_req, res) => {
    const stats = {
      uptime: Math.floor(process.uptime()),
      memory: process.memoryUsage(),
      cpu: process.cpuUsage(),
      environments: loadEnvironmentRegistry().length,
      sessions: (() => {
        const payload = loadSessionStore();
        return Object.keys(payload.sessions).length;
      })(),
      lsp: getSessionStats(lspSessions),
      caches: {
        definition: getDefinitionCacheStats(),
        directory: getDirectoryCacheStats(),
      },
    };
    res.json({ ok: true, stats });
  });
  // 调试端点：列出所有环境（带详细信息）
  app.get("/api/debug/environments", (_req, res) => {
    const environments = loadEnvironmentRegistry().map((env) => ({
      id: env.id,
      label: env.label,
      source: env.source,
      hostAlias: env.hostAlias,
      hostName: env.hostName,
      port: env.port,
      user: env.user,
      hasSecret: env.hasSecret,
      lastUsedAt: env.lastUsedAt,
      defaultWorkspacePath: env.defaultWorkspacePath,
    }));
    res.json({ ok: true, environments });
  });

  // 调试端点：查看会话存储
  app.get("/api/debug/sessions", (_req, res) => {
    const payload = loadSessionStore();
    const sessions = Object.entries(payload.sessions).map(([id, session]) => ({
      environmentId: id,
      currentPath: session.currentPath,
      openTabs: session.openTabs,
      currentFilePath: session.currentFilePath,
      cursorCount: Object.keys(session.cursorPositions).length,
    }));
    res.json({ ok: true, sessions, lastSelectedId: payload.lastSelectedId });
  });

  // 调试端点：获取服务器环境信息
  app.get("/api/debug/env", (_req, res) => {
    const relevantEnv: Record<string, string> = {};
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("REMOTE_IDE_") || key === "PORT") {
        relevantEnv[key] = process.env[key] ?? "";
      }
    }
    res.json({ ok: true, env: relevantEnv });
  });
  // 批量操作：重置所有 LSP 会话
  app.post("/api/lsp/reset-all", (_req, res) => {
    const before = getSessionStats(lspSessions);
    for (const id of getAllActiveSessionIds(lspSessions)) {
      lspSessions.resetSession(id, "batch reset all");
    }
    const after = getSessionStats(lspSessions);
    res.json({
      ok: true,
      message: "all LSP sessions reset",
      before,
      after,
    });
  });

  // 批量操作：清除所有缓存
  app.post("/api/cache/clear-all", (_req, res) => {
    const definitionCleared = clearDefinitionCache();
    const directoryCleared = clearDirectoryCache();
    clearProbeCache();
    res.json({
      ok: true,
      cleared: {
        definition: definitionCleared,
        directory: directoryCleared,
        probe: true,
      },
    });
  });

  // 批量操作：清除所有会话数据
  app.post("/api/sessions/clear-all", (_req, res) => {
    const before = loadSessionStore();
    clearAllSessions();
    res.json({
      ok: true,
      message: "all sessions cleared",
      previousSessionCount: Object.keys(before.sessions).length,
    });
  });
  // 检查环境 ID 是否有效
  app.get("/api/validate/environment-id", (req, res) => {
    const id = typeof req.query?.id === "string" ? req.query.id : "";
    const valid = isValidEnvironmentId(id);
    res.json({ ok: true, valid, id });
  });

  // 检查远程路径是否有效
  app.get("/api/validate/remote-path", (req, res) => {
    const path = typeof req.query?.path === "string" ? req.query.path : "";
    const valid = isValidRemotePath(path);
    res.json({ ok: true, valid, path });
  });

  // 比较版本号





  app.listen(port, () => {
    console.log(`Remote IDE prototype listening on http://localhost:${port}`);
  });

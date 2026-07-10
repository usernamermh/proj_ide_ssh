import express from "express";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { dirname as posixDirname, isAbsolute as isAbsolutePosix, normalize as normalizePosix, resolve as resolvePosix } from "node:path/posix";
import { WebSocketServer, WebSocket } from "ws";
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
import {
  changeLspDocumentViaRemoteAgent,
  closeTerminalViaRemoteAgent,
  completionViaRemoteAgent,
  createTerminalViaRemoteAgent,
  closeDirectoryWatchViaRemoteAgent,
  definitionViaRemoteAgent,
  disconnectLspViaRemoteAgent,
  disposeAllRemoteAgents,
  execTerminalViaRemoteAgent,
  ensureLspViaRemoteAgent,
  getAgentEventCursorViaRemoteAgent,
  getLocalRemoteAgentStats,
  getRemoteAgentHealth,
  getRemoteAgentLogLevel,
  getRemoteAgentStats,
  getLspDiagnosticsViaRemoteAgent,
  getLspStatusViaRemoteAgent,
  hoverViaRemoteAgent,
  isRemoteAgentEnabled,
  isRemoteAgentLspEnabled,
  isRemoteAgentTerminalEnabled,
  openLspDocumentViaRemoteAgent,
  pingRemoteAgent,
  readAgentEventsViaRemoteAgent,
  readTerminalViaRemoteAgent,
  resizeTerminalViaRemoteAgent,
  resetLspViaRemoteAgent,
  setRemoteAgentLogLevel,
  saveLspDocumentViaRemoteAgent,
  shutdownRemoteAgent,
  subscribeTerminalViaRemoteAgent,
  watchDirectoryViaRemoteAgent,
  writeTerminalDataViaRemoteAgent,
  writeTerminalInputViaRemoteAgent,
} from "./core/remoteAgent";

const app = express();
const httpServer = createServer(app);
const terminalSocketServer = new WebSocketServer({ noServer: true });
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
const directoryPageSize = Number.parseInt(
  process.env.REMOTE_IDE_DIRECTORY_PAGE_SIZE ?? "200",
  10,
);
const directoryHotCacheTtlMs = Number.parseInt(
  process.env.REMOTE_IDE_DIRECTORY_HOT_CACHE_TTL_MS ?? "120000",
  10,
);
const LSP_HOVER_TIMEOUT_MS = 5000;
const LSP_DEFINITION_TIMEOUT_MS = 8000;
const LSP_COMPLETION_TIMEOUT_MS = 3500;
const LARGE_FILE_PREVIEW_BYTES = Number.parseInt(process.env.REMOTE_IDE_LARGE_FILE_PREVIEW_BYTES ?? "524288", 10);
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
    backend: "agent" | "jedi" | "pyright";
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
    lastAccessedAt: number;
    hotUntilAt: number;
    entries: Awaited<ReturnType<typeof listRemoteDirectory>>["entries"];
    childDirCountsComplete: boolean;
  }
>();

type DirectoryListingResult = Awaited<ReturnType<typeof listRemoteDirectory>>;
type DirectoryEntries = DirectoryListingResult["entries"];
type DirectoryEntry = DirectoryEntries[number];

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
    backend: "agent" | "jedi" | "pyright";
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

function buildOfflineAgentSnapshot(selected: EnvironmentRecord, message: string) {
  const nowMs = Date.now();
  return {
    ok: true,
    environmentId: selected.id,
    hostAlias: selected.hostAlias,
    health: {
      ok: false,
      status: "offline",
      protocolVersion: "unknown",
      agentSessionId: "offline",
      logLevel: "info",
      nowMs,
      startedAtMs: nowMs,
      uptimeMs: 0,
      terminalSessionCount: 0,
      lspSessionCount: 0,
      watchSessionCount: 0,
      recentErrors: [message],
    },
    stats: {
      ok: false,
      status: "offline",
      protocolVersion: "unknown",
      agentSessionId: "offline",
      logLevel: "info",
      nowMs,
      startedAtMs: nowMs,
      uptimeMs: 0,
      terminalSessionCount: 0,
      lspSessionCount: 0,
      watchSessionCount: 0,
      recentErrors: [message],
      terminalSessions: [],
      lspSessions: [],
    },
  };
}

async function resolveLspEnvironmentTarget(
  selected: EnvironmentRecord,
  remotePath: string,
  workspacePathHint: string,
): Promise<EnvironmentRecord> {
  if (workspacePathHint) {
    return {
      ...selected,
      id: `${selected.id}::workspace::${workspacePathHint}`,
      defaultWorkspacePath: workspacePathHint,
    };
  }
  if (remotePath) {
    return resolveProjectEnvironment(selected, remotePath);
  }
  return selected;
}

function isPythonRemotePath(remotePath: string, languageId = ""): boolean {
  return languageId === "python" || remotePath.toLowerCase().endsWith(".py");
}

async function getLspSnapshot(
  selected: EnvironmentRecord,
  remotePath: string,
  workspacePathHint: string,
): Promise<{
  ok: true;
  status: unknown;
  diagnostics: unknown[];
  environmentId: string;
  backend: "agent" | "local";
  remotePath: string;
}> {
  if (remotePath && !isPythonRemotePath(remotePath)) {
    return {
      ok: true,
      status: defaultLspStatus(""),
      diagnostics: [],
      environmentId: selected.id,
      backend: "local",
      remotePath,
    };
  }
  const envForFile = await resolveLspEnvironmentTarget(selected, remotePath, workspacePathHint);
  if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
    try {
      const statusResult = await getLspStatusViaRemoteAgent(selected, envForFile.defaultWorkspacePath);
      const diagnostics =
        remotePath && envForFile.defaultWorkspacePath
          ? (await getLspDiagnosticsViaRemoteAgent(selected, envForFile.defaultWorkspacePath, remotePath)).diagnostics
          : [];
      return {
        ok: true,
        status: statusResult.status,
        diagnostics,
        environmentId: envForFile.id,
        backend: "agent",
        remotePath,
      };
    } catch (error) {
      perfLog("server.lsp.snapshot.agentFallback", {
        environmentId: envForFile.id,
        hostAlias: selected.hostAlias,
        remotePath,
        workspacePath: envForFile.defaultWorkspacePath,
        fallbackReason: "agent-lspSnapshot-failed",
        message: error instanceof Error ? error.message : "agent lsp snapshot failed",
      });
    }
  }
  const existing =
    lspSessions.getExistingSession(envForFile.id) ??
    (remotePath ? lspSessions.findSessionByRemotePath(remotePath) : null) ??
    (envForFile.defaultWorkspacePath ? lspSessions.findSessionByWorkspacePath(envForFile.defaultWorkspacePath) : null);
  return {
    ok: true,
    status: existing ? existing.getStatus() : defaultLspStatus(envForFile.defaultWorkspacePath ?? ""),
    diagnostics: remotePath && existing ? existing.getDiagnostics(remotePath) : [],
    environmentId: envForFile.id,
    backend: "local",
    remotePath,
  };
}

function makeDirectoryCacheKey(environmentId: string, remotePath: string): string {
  return `${environmentId}::${remotePath}`;
}

function getCachedDirectoryEntries(
  environmentId: string,
  remotePath: string,
  options: {
    allowStaleHot?: boolean;
  } = {},
) {
  const key = makeDirectoryCacheKey(environmentId, remotePath);
  const cached = directoryCache.get(key);
  if (!cached) {
    return null;
  }
  const now = Date.now();
  cached.lastAccessedAt = now;
  cached.hotUntilAt = Math.max(cached.hotUntilAt, now + directoryHotCacheTtlMs);
  const ageMs = now - cached.fetchedAt;
  if (ageMs > directoryCacheTtlMs) {
    if (options.allowStaleHot && cached.hotUntilAt > now) {
      return {
        ...cached,
        ageMs,
        stale: true,
        hot: true,
      };
    }
    directoryCache.delete(key);
    return null;
  }
  return {
    ...cached,
    ageMs,
    stale: false,
    hot: cached.hotUntilAt > now,
  };
}

function setCachedDirectoryEntries(
  environmentId: string,
  remotePath: string,
  entries: DirectoryEntries,
  childDirCountsComplete = true,
): void {
  const now = Date.now();
  directoryCache.set(makeDirectoryCacheKey(environmentId, remotePath), {
    fetchedAt: now,
    lastAccessedAt: now,
    hotUntilAt: now + directoryHotCacheTtlMs,
    entries,
    childDirCountsComplete,
  });
}


// 获取 directory cache 统计信息
function getDirectoryCacheStats(): { size: number; ttlMs: number; hotTtlMs: number } {
  return {
    size: directoryCache.size,
    ttlMs: directoryCacheTtlMs,
    hotTtlMs: directoryHotCacheTtlMs,
  };
}

function paginateDirectoryEntries(entries: DirectoryEntries, offsetRaw?: unknown, limitRaw?: unknown) {
  const totalEntryCount = entries.length;
  const pageOffset = Math.max(0, Number.parseInt(String(offsetRaw ?? "0"), 10) || 0);
  const requestedLimit = Number.parseInt(String(limitRaw ?? directoryPageSize), 10) || directoryPageSize;
  const pageLimit = Math.max(1, requestedLimit);
  const pagedEntries = entries.slice(pageOffset, pageOffset + pageLimit);
  const returnedEntryCount = pagedEntries.length;
  const nextOffset = pageOffset + returnedEntryCount;
  return {
    entries: pagedEntries,
    pageOffset,
    pageLimit,
    totalEntryCount,
    returnedEntryCount,
    hasMore: nextOffset < totalEntryCount,
    nextOffset,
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

function invalidateDirectoryCacheForChange(environmentId: string, remotePath: string): string[] {
  const invalidated = new Set<string>();
  let currentPath = normalizePosix(remotePath);
  while (currentPath) {
    const key = makeDirectoryCacheKey(environmentId, currentPath);
    if (directoryCache.delete(key)) {
      invalidated.add(currentPath);
      perfLog("server.directory.cache.invalidate", {
        environmentId,
        remotePath: currentPath,
        reason: "watch-change",
      });
    }
    if (currentPath === "/") {
      break;
    }
    const parentPath = posixDirname(currentPath);
    if (!parentPath || parentPath === currentPath) {
      break;
    }
    currentPath = parentPath;
  }
  return [...invalidated];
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
  entries: DirectoryEntries,
): void {
  setCachedDirectoryEntries(environmentId, remotePath, entries, true);
  perfLog("server.directory.cache.refresh", {
    environmentId,
    remotePath,
    entryCount: entries.length,
  });
}

const directoryPrefetchInflight = new Map<string, Promise<void>>();
const directoryHotRefreshInflight = new Map<string, Promise<void>>();

function summarizePrefetchCandidate(entry: DirectoryEntry) {
  return {
    path: entry.path,
    childEntryCount: entry.childEntryCount ?? null,
  };
}

function getSmallChildDirectoryCandidates(entries: DirectoryEntries): DirectoryEntry[] {
  return entries
    .filter(
      (entry) =>
        entry.isDirectory &&
        typeof entry.childEntryCount === "number" &&
        entry.childEntryCount >= 0 &&
        entry.childEntryCount < smallDirectoryPrefetchThreshold,
    )
    .sort((a, b) => (a.childEntryCount ?? Number.MAX_SAFE_INTEGER) - (b.childEntryCount ?? Number.MAX_SAFE_INTEGER))
    .slice(0, Math.max(0, childDirectoryPrefetchCandidateLimit));
}

async function prefetchSmallChildDirectories(
  environment: EnvironmentRecord,
  parentPath: string,
  entries: DirectoryEntries,
  options: {
    includeEntries?: boolean;
  } = {},
): Promise<
  Array<{
    path: string;
    entries: DirectoryEntries;
    childDirCountsComplete: boolean;
    fromCache: boolean;
  }>
> {
  const candidates = getSmallChildDirectoryCandidates(entries);
  if (!candidates.length) {
    return [];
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

  const includeEntries = options.includeEntries === true;
  const prefetchedResults: Array<{
    path: string;
    entries: DirectoryEntries;
    childDirCountsComplete: boolean;
    fromCache: boolean;
  }> = [];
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
        const cached = getCachedDirectoryEntries(environment.id, next.path);
        if (cached) {
          if (includeEntries) {
            prefetchedResults.push({
              path: next.path,
              entries: cached.entries,
              childDirCountsComplete: cached.childDirCountsComplete,
              fromCache: true,
            });
          }
          continue;
        }
        const inflight = directoryPrefetchInflight.get(cacheKey);
        if (inflight) {
          await inflight.catch(() => {});
          const warmed = getCachedDirectoryEntries(environment.id, next.path);
          if (includeEntries && warmed) {
            prefetchedResults.push({
              path: next.path,
              entries: warmed.entries,
              childDirCountsComplete: warmed.childDirCountsComplete,
              fromCache: true,
            });
          }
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
            if (includeEntries) {
              prefetchedResults.push({
                path: next.path,
                entries: childListing.entries,
                childDirCountsComplete: childListing.childDirCountsComplete,
                fromCache: false,
              });
            }
            perfLog("server.directory.prefetch.complete", {
              environmentId: environment.id,
              hostAlias: environment.hostAlias,
              parentPath,
              remotePath: next.path,
              phase: "background-prefetch",
              entryCount: childListing.entries.length,
              elapsedMs: Date.now() - startedAt,
            });
          } catch (error) {
            perfLog("server.directory.prefetch.error", {
              environmentId: environment.id,
              hostAlias: environment.hostAlias,
              parentPath,
              remotePath: next.path,
              phase: "background-prefetch",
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
  return prefetchedResults;
}

async function refreshHotDirectoryCacheInBackground(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const cacheKey = makeDirectoryCacheKey(environment.id, remotePath);
  const inflight = directoryHotRefreshInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }
  const task = (async () => {
    const startedAt = Date.now();
    try {
      const listing = await listRemoteDirectory(environment, remotePath, {
        includeFileSizes: false,
        includeChildDirCounts: true,
        childDirCountLimit: childDirectoryProbeLimit,
        maxChildDirCountProbes: childDirectoryProbeBudget,
      });
      setCachedDirectoryEntries(environment.id, remotePath, listing.entries, listing.childDirCountsComplete);
      perfLog("server.directory.cache.hotRefresh.complete", {
        environmentId: environment.id,
        hostAlias: environment.hostAlias,
        remotePath,
        entryCount: listing.entries.length,
        childDirCountsComplete: listing.childDirCountsComplete,
        elapsedMs: Date.now() - startedAt,
      });
      await prefetchSmallChildDirectories(environment, remotePath, listing.entries);
    } catch (error) {
      perfLog("server.directory.cache.hotRefresh.error", {
        environmentId: environment.id,
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : "hot directory cache refresh failed",
      });
    } finally {
      directoryHotRefreshInflight.delete(cacheKey);
    }
  })();
  directoryHotRefreshInflight.set(cacheKey, task);
  return task;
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

function writeSseMessage(res: express.Response, event: string, payload: unknown): void {
  const json = JSON.stringify(payload);
  res.write(`event: ${event}\n`);
  for (const line of json.split("\n")) {
    res.write(`data: ${line}\n`);
  }
  res.write("\n");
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


app.use(express.json({ limit: "16mb" }));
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
app.use("/vendor/xterm", express.static(join(process.cwd(), "node_modules", "xterm"), {
  etag: false,
  lastModified: false,
  cacheControl: false,
  setHeaders: (res) => applyNoStore(res),
}));
app.use("/vendor/xterm-addon-fit", express.static(join(process.cwd(), "node_modules", "@xterm", "addon-fit"), {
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
    remoteAgentFilesEnabled: isRemoteAgentEnabled(),
    remoteAgentTerminalEnabled: isRemoteAgentTerminalEnabled(),
    remoteAgentLspEnabled: isRemoteAgentLspEnabled(),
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
  const offset = req.query.offset;
  const limit = req.query.limit;

  if (!remotePath) {
    res.status(400).json({ ok: false, message: "workspace path is missing" });
    return;
  }

  try {
    const startedAt = Date.now();
    const cachedEntries = getCachedDirectoryEntries(selected.id, remotePath, { allowStaleHot: true });
    if (cachedEntries) {
      const page = paginateDirectoryEntries(cachedEntries.entries, offset, limit);
      perfLog(cachedEntries.stale ? "server.directory.cache.hotHit" : "server.directory.cache.hit", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        entryCount: cachedEntries.entries.length,
        returnedEntryCount: page.returnedEntryCount,
        pageOffset: page.pageOffset,
        pageLimit: page.pageLimit,
        hasMore: page.hasMore,
        childDirCountsComplete: cachedEntries.childDirCountsComplete,
        ageMs: cachedEntries.ageMs,
        stale: cachedEntries.stale,
        hot: cachedEntries.hot,
      });
      res.json({
        ok: true,
        path: remotePath,
        entries: page.entries,
        childDirCountsComplete: cachedEntries.childDirCountsComplete,
        cached: true,
        stale: cachedEntries.stale,
        hot: cachedEntries.hot,
        pageOffset: page.pageOffset,
        pageLimit: page.pageLimit,
        returnedEntryCount: page.returnedEntryCount,
        totalEntryCount: page.totalEntryCount,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
      });
      if (cachedEntries.stale) {
        void refreshHotDirectoryCacheInBackground(selected, remotePath);
      }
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
    const page = paginateDirectoryEntries(listing.entries, offset, limit);
    perfLog("server.directory.list", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      entryCount: listing.entries.length,
      returnedEntryCount: page.returnedEntryCount,
      pageOffset: page.pageOffset,
      pageLimit: page.pageLimit,
      hasMore: page.hasMore,
      phase: "first-paint",
      elapsedMs: Date.now() - startedAt,
      includeFileSizes: false,
      includeChildDirCounts: true,
      maxChildDirCountProbes: childDirectoryProbeBudget,
      childDirCountsComplete: listing.childDirCountsComplete,
    });
    res.json({
      ok: true,
      path: remotePath,
      entries: page.entries,
      childDirCountsComplete: listing.childDirCountsComplete,
      pageOffset: page.pageOffset,
      pageLimit: page.pageLimit,
      returnedEntryCount: page.returnedEntryCount,
      totalEntryCount: page.totalEntryCount,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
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

app.get("/api/environments/:id/files/enrich", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath =
    typeof req.query.path === "string" && req.query.path
      ? req.query.path
      : selected.defaultWorkspacePath;
  const offset = req.query.offset;
  const limit = req.query.limit;

  if (!remotePath) {
    res.status(400).json({ ok: false, message: "workspace path is missing" });
    return;
  }

  try {
    const startedAt = Date.now();
    const cachedParent = getCachedDirectoryEntries(selected.id, remotePath);
    const parentListing =
      cachedParent ??
      {
        fetchedAt: Date.now(),
        ...(await listRemoteDirectory(selected, remotePath, {
          includeFileSizes: false,
          includeChildDirCounts: true,
          childDirCountLimit: childDirectoryProbeLimit,
          maxChildDirCountProbes: childDirectoryProbeBudget,
        })),
      };
    if (!cachedParent) {
      setCachedDirectoryEntries(
        selected.id,
        remotePath,
        parentListing.entries,
        parentListing.childDirCountsComplete,
      );
    }
    const prefetchedDirectories = await prefetchSmallChildDirectories(selected, remotePath, parentListing.entries, {
      includeEntries: true,
    });
    perfLog("server.directory.enrich", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      phase: "background-enrich",
      candidateCount: getSmallChildDirectoryCandidates(parentListing.entries).length,
      prefetchedCount: prefetchedDirectories.length,
      elapsedMs: Date.now() - startedAt,
    });
    res.json({
      ok: true,
      path: remotePath,
      candidateCount: getSmallChildDirectoryCandidates(parentListing.entries).length,
      directories: prefetchedDirectories.map((item) => ({
        path: item.path,
        entries: item.entries,
        childDirCountsComplete: item.childDirCountsComplete,
        fromCache: item.fromCache,
      })),
    });
  } catch (error) {
    perfLog("server.directory.enrich.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "directory enrich failed",
    });
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "directory enrich failed",
    });
  }
});

app.get("/api/environments/:id/files/stream", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const rawPaths = Array.isArray(req.query.path)
    ? req.query.path
    : typeof req.query.path === "string"
      ? [req.query.path]
      : [];
  const remotePaths = [...new Set(rawPaths.map((value) => String(value || "")).filter(Boolean))];
  if (!remotePaths.length) {
    res.status(400).json({ ok: false, message: "at least one path is required" });
    return;
  }
  if (!isRemoteAgentEnabled()) {
    res.status(400).json({ ok: false, message: "directory stream requires remote agent files" });
    return;
  }

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  let lastHeartbeatAt = Date.now();
  const watches = await Promise.all(
    remotePaths.map(async (remotePath, index) =>
      watchDirectoryViaRemoteAgent(selected, remotePath, `${selected.id}-${index}-${Date.now()}`),
    ),
  );
  writeSseMessage(res, "ready", {
    ok: true,
    paths: watches.map((item) => item.path),
  });
  const watchIds = new Set(watches.map((item) => item.watchId));
  const watchedPaths = new Set(watches.map((item) => item.path));
  let cursor = (await getAgentEventCursorViaRemoteAgent(selected)).cursor;

  const pump = async () => {
    if (closed) {
      return;
    }
    try {
      const payload = await readAgentEventsViaRemoteAgent(selected, cursor);
      cursor = payload.cursor;
      const changedPaths = payload.events
        .filter(
          (item) =>
            item.type === "fs.watch"
            && item.changed
            && typeof item.path === "string"
            && watchIds.has(String(item.watchId || ""))
            && watchedPaths.has(item.path),
        )
        .map((item) => String(item.path));
      const uniqueChangedPaths = [...new Set(changedPaths)];
      for (const changedPath of uniqueChangedPaths) {
        const invalidatedPaths = invalidateDirectoryCacheForChange(selected.id, changedPath);
        perfLog("server.directory.watch.changed", {
          environmentId: selected.id,
          hostAlias: selected.hostAlias,
          remotePath: changedPath,
          watchMode: "agent-events",
          invalidatedPaths,
        });
      }
      if (uniqueChangedPaths.length) {
        writeSseMessage(res, "update", {
          ok: true,
          paths: uniqueChangedPaths,
        });
        lastHeartbeatAt = Date.now();
      } else if (Date.now() - lastHeartbeatAt >= 15000) {
        res.write(": keepalive\n\n");
        lastHeartbeatAt = Date.now();
      }
    } catch (error) {
      writeSseMessage(res, "error", {
        ok: false,
        message: error instanceof Error ? error.message : "directory stream failed",
      });
      closed = true;
      res.end();
    }
  };

  const interval = setInterval(() => {
    void pump();
  }, 1000);
  interval.unref?.();
  void pump();

  req.on("close", () => {
    closed = true;
    clearInterval(interval);
    void Promise.all(watches.map((item) => closeDirectoryWatchViaRemoteAgent(selected, item.watchId).catch(() => null)));
  });
});

app.get("/api/environments/:id/file", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.query.path === "string" ? req.query.path : "";
  const offset = Number.isFinite(Number(req.query.offset)) ? Math.max(0, Number(req.query.offset)) : 0;
  const maxBytes = Number.isFinite(Number(req.query.maxBytes)) ? Math.max(0, Number(req.query.maxBytes)) : 0;
  if (!remotePath) {
    res.status(400).json({ ok: false, message: "file path is required" });
    return;
  }

  try {
    const startedAt = Date.now();
    const file = await readRemoteTextFile(selected, remotePath, {
      offset,
      maxBytes,
    });
    perfLog("server.file.read", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      size: file.metadata.size,
      elapsedMs: Date.now() - startedAt,
      offset,
      maxBytes,
      truncated: file.preview?.truncated ?? false,
    });
    res.json({
      ok: true,
      file,
      largeFilePreviewBytes: LARGE_FILE_PREVIEW_BYTES,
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
    const startedAt = Date.now();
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
    const invalidatedPaths = invalidateDirectoryCacheForChange(selected.id, remotePath);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      const changeResult = await changeLspDocumentViaRemoteAgent(
        selected,
        envForFile.defaultWorkspacePath,
        remotePath,
        content,
      );
      const saveResult = await saveLspDocumentViaRemoteAgent(
        selected,
        envForFile.defaultWorkspacePath,
        remotePath,
      );
      perfLog("server.file.write", {
        environmentId: envForFile.id,
        hostAlias: selected.hostAlias,
        remotePath,
        bytesWritten: result.bytesWritten,
        diagnosticCount: saveResult.diagnostics.length,
        invalidatedPaths,
        elapsedMs: Date.now() - startedAt,
        backend: "agent",
      });
      res.json({
        ok: true,
        result,
        diagnostics: saveResult.diagnostics,
        status: saveResult.status,
        changeStatus: changeResult.status,
        backend: "agent",
      });
      return;
    }
    const session = lspSessions.getSession(envForFile);
    await session.changeDocument(remotePath, content);
    await session.saveDocument(remotePath);
    perfLog("server.file.write", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      bytesWritten: result.bytesWritten,
      diagnosticCount: session.getDiagnostics(remotePath).length,
      invalidatedPaths,
      elapsedMs: Date.now() - startedAt,
      backend: "local",
    });
    res.json({
      ok: true,
      result,
      diagnostics: session.getDiagnostics(remotePath),
      status: session.getStatus(),
      backend: "local",
    });
  } catch (error) {
    perfLog("server.file.write.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "file write failed",
    });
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

    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await ensureLspViaRemoteAgent(selected, envForFile.defaultWorkspacePath);
        res.json({
          ok: true,
          status: result.status,
          environmentId: envForFile.id,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.bootstrap.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          fallbackReason: "agent-ensureLsp-failed",
          message: error instanceof Error ? error.message : "agent lsp bootstrap failed",
        });
      }
    }

    const session = lspSessions.getSession(envForFile);
    await session.ensureStarted();
    res.json({
      ok: true,
      status: session.getStatus(),
      environmentId: envForFile.id,
      backend: "local",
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
    res.json(await getLspSnapshot(selected, remotePath, workspacePathHint));
  } catch (error) {
    res.status(500).json({
      ok: false,
      message: error instanceof Error ? error.message : "failed to fetch lsp status",
    });
  }
});

app.get("/api/environments/:id/lsp/stream", async (req, res) => {
  const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
  if (!selected) {
    res.status(404).json({ ok: false, message: "environment not found" });
    return;
  }

  const remotePath = typeof req.query.path === "string" ? req.query.path : "";
  const workspacePathHint = typeof req.query.workspacePath === "string" ? req.query.workspacePath : "";

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const envForFile = await resolveLspEnvironmentTarget(selected, remotePath, workspacePathHint);
  let closed = false;
  let lastSerialized = "";
  let lastSentAt = 0;

  const sendEvent = (event: string, payload: unknown) => {
    if (closed) {
      return;
    }
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const initialSnapshot = await getLspSnapshot(selected, remotePath, workspacePathHint);

  if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath && initialSnapshot.backend === "agent") {
    sendEvent("ready", initialSnapshot);
    lastSerialized = JSON.stringify(initialSnapshot);
    lastSentAt = Date.now();
    let cursor = (await getAgentEventCursorViaRemoteAgent(selected)).cursor;

    const interval = setInterval(() => {
      void (async () => {
        if (closed) {
          return;
        }
        try {
          const payload = await readAgentEventsViaRemoteAgent(selected, cursor);
          cursor = payload.cursor;
          const relevant = (payload.events || []).filter(
            (event) =>
              event.workspacePath === envForFile.defaultWorkspacePath &&
              (!remotePath || !event.path || event.path === remotePath || event.type === "lsp.status" || event.type === "lsp.exit"),
          );
          if (relevant.length) {
            const snapshot = await getLspSnapshot(selected, remotePath, workspacePathHint);
            const serialized = JSON.stringify(snapshot);
            if (serialized !== lastSerialized) {
              sendEvent("update", snapshot);
              lastSerialized = serialized;
              lastSentAt = Date.now();
              perfLog("server.lsp.stream.event", {
                environmentId: selected.id,
                hostAlias: selected.hostAlias,
                remotePath,
                workspacePath: envForFile.defaultWorkspacePath,
                eventCount: relevant.length,
                eventTypes: relevant.map((event) => event.type),
              });
            }
          } else if (Date.now() - lastSentAt > 15000) {
            sendEvent("keepalive", { ok: true, at: Date.now() });
            lastSentAt = Date.now();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "failed to stream lsp status";
          sendEvent("error", { ok: false, message, remotePath });
          closed = true;
          clearInterval(interval);
          res.end();
        }
      })();
    }, 250);
    interval.unref?.();
    req.on("close", () => {
      closed = true;
      clearInterval(interval);
      res.end();
    });
    return;
  }

  let inflight = false;
  const emitSnapshot = async (force = false) => {
    if (closed || inflight) {
      return;
    }
    inflight = true;
    const startedAt = Date.now();
    try {
      const snapshot = await getLspSnapshot(selected, remotePath, workspacePathHint);
      const serialized = JSON.stringify(snapshot);
      if (force || serialized !== lastSerialized) {
        sendEvent(force && !lastSerialized ? "ready" : "update", snapshot);
        lastSerialized = serialized;
        lastSentAt = Date.now();
        perfLog("server.lsp.stream.emit", {
          environmentId: selected.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: workspacePathHint,
          backend: snapshot.backend,
          elapsedMs: Date.now() - startedAt,
          changed: true,
        });
      } else if (Date.now() - lastSentAt > 15000) {
        sendEvent("keepalive", { ok: true, at: Date.now() });
        lastSentAt = Date.now();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "failed to stream lsp status";
      sendEvent("error", {
        ok: false,
        message,
        remotePath,
      });
      perfLog("server.lsp.stream.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        workspacePath: workspacePathHint,
        elapsedMs: Date.now() - startedAt,
        message,
      });
    } finally {
      inflight = false;
    }
  };

  const interval = setInterval(() => {
    void emitSnapshot(false);
  }, 1000);
  interval.unref?.();

  req.on("close", () => {
    closed = true;
    clearInterval(interval);
    res.end();
  });

  await emitSnapshot(true);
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

    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await resetLspViaRemoteAgent(selected, envForFile.defaultWorkspacePath);
        res.json({
          ok: true,
          reset: result.reset,
          environmentId: envForFile.id,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.reset.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          fallbackReason: "agent-lspReset-failed",
          message: error instanceof Error ? error.message : "agent lsp reset failed",
        });
      }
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
      backend: "local",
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

    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await disconnectLspViaRemoteAgent(selected, envForFile.defaultWorkspacePath);
        res.json({
          ok: true,
          disconnected: result.disconnected,
          environmentId: envForFile.id,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.disconnect.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          fallbackReason: "agent-lspDisconnect-failed",
          message: error instanceof Error ? error.message : "agent lsp disconnect failed",
        });
      }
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
      backend: "local",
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
  if (!isPythonRemotePath(remotePath, languageId)) {
    res.json({
      ok: true,
      diagnostics: [],
      status: defaultLspStatus(""),
      backend: "local",
      skipped: true,
      skipReason: "unsupported-file",
    });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await openLspDocumentViaRemoteAgent(
          selected,
          envForFile.defaultWorkspacePath,
          remotePath,
          content,
          languageId,
        );
        perfLog("server.lsp.open", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          languageId,
          contentLength: content.length,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        res.json({
          ok: true,
          diagnostics: result.diagnostics,
          status: result.status,
          backend: "agent",
        });
        if (languageId === "python" || remotePath.endsWith(".py")) {
          void warmPythonIntel(envForFile).catch(() => {});
        }
        return;
      } catch (error) {
        perfLog("server.lsp.open.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          languageId,
          fallbackReason: "agent-lspOpen-failed",
          message: error instanceof Error ? error.message : "agent lsp open failed",
        });
      }
    }

    const session = lspSessions.getSession(envForFile);
    await session.openDocument(remotePath, content, languageId);
    perfLog("server.lsp.open", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      languageId,
      contentLength: content.length,
      elapsedMs: Date.now() - startedAt,
      backend: "local",
    });
    res.json({
      ok: true,
      diagnostics: session.getDiagnostics(remotePath),
      status: session.getStatus(),
      backend: "local",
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
  if (!isPythonRemotePath(remotePath)) {
    res.json({
      ok: true,
      diagnostics: [],
      status: defaultLspStatus(""),
      backend: "local",
      skipped: true,
      skipReason: "unsupported-file",
    });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await changeLspDocumentViaRemoteAgent(
          selected,
          envForFile.defaultWorkspacePath,
          remotePath,
          content,
        );
        res.json({
          ok: true,
          diagnostics: result.diagnostics,
          status: result.status,
          backend: "agent",
        });
        perfLog("server.lsp.change", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          contentLength: content.length,
          diagnosticCount: result.diagnostics.length,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.change.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          fallbackReason: "agent-lspChange-failed",
          message: error instanceof Error ? error.message : "agent lsp change failed",
        });
      }
    }

    const session = lspSessions.getSession(envForFile);
    await session.changeDocument(remotePath, content);
    const diagnostics = session.getDiagnostics(remotePath);
    perfLog("server.lsp.change", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      workspacePath: envForFile.defaultWorkspacePath,
      contentLength: content.length,
      diagnosticCount: diagnostics.length,
      elapsedMs: Date.now() - startedAt,
      backend: "local",
    });
    res.json({
      ok: true,
      diagnostics,
      status: session.getStatus(),
      backend: "local",
    });
  } catch (error) {
    perfLog("server.lsp.change.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "failed to sync document change",
    });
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
  if (!isPythonRemotePath(remotePath)) {
    res.json({
      ok: true,
      diagnostics: [],
      status: defaultLspStatus(""),
      backend: "local",
      skipped: true,
      skipReason: "unsupported-file",
    });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await getLspDiagnosticsViaRemoteAgent(selected, envForFile.defaultWorkspacePath, remotePath);
        perfLog("server.lsp.diagnostics", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          diagnosticCount: result.diagnostics.length,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        res.json({
          ok: true,
          diagnostics: result.diagnostics,
          status: result.status,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.diagnostics.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          fallbackReason: "agent-lspDiagnostics-failed",
          message: error instanceof Error ? error.message : "agent lsp diagnostics failed",
        });
      }
    }

    const session = lspSessions.getSession(envForFile);
    await session.ensureStarted();
    const diagnostics = session.getDiagnostics(remotePath);
    perfLog("server.lsp.diagnostics", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      workspacePath: envForFile.defaultWorkspacePath,
      diagnosticCount: diagnostics.length,
      elapsedMs: Date.now() - startedAt,
      backend: "local",
    });
    res.json({
      ok: true,
      diagnostics,
      status: session.getStatus(),
      backend: "local",
    });
  } catch (error) {
    perfLog("server.lsp.diagnostics.error", {
      environmentId: selected.id,
      hostAlias: selected.hostAlias,
      remotePath,
      message: error instanceof Error ? error.message : "failed to fetch diagnostics",
    });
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
  if (!isPythonRemotePath(remotePath)) {
    res.json({ ok: true, hover: null, backend: "unsupported" });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await hoverViaRemoteAgent(selected, envForFile.defaultWorkspacePath, remotePath, {
          line,
          character,
        });
        perfLog("server.lsp.hover", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          line,
          character,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        res.json({ ok: true, hover: result.hover, backend: "agent" });
        return;
      } catch (error) {
        perfLog("server.lsp.hover.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          line,
          character,
          fallbackReason: "agent-lspHover-failed",
          message: error instanceof Error ? error.message : "agent lsp hover failed",
        });
      }
    }
    const session = lspSessions.getSession(envForFile);
    const hover = await retryOnTimeout(
      () => session.hover(remotePath, { line, character }),
      LSP_HOVER_TIMEOUT_MS,
      "LSP hover",
    );
    perfLog("server.lsp.hover", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      line,
      character,
      elapsedMs: Date.now() - startedAt,
      backend: "pyright",
    });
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
  if (!isPythonRemotePath(remotePath)) {
    res.json({ ok: true, locations: [], backend: "unsupported" });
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
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await definitionViaRemoteAgent(selected, envForFile.defaultWorkspacePath, remotePath, {
          line,
          character,
        });
        const payload = {
          ok: true,
          locations: result.locations,
          locationsResolved: result.locations.map((location) => ({
            ...location,
            path: lspSessions.uriToRemotePath(location.uri),
          })),
          backend: "agent",
        } as const;
        rememberDefinitionCache(definitionCacheKey, {
          locations: payload.locations,
          locationsResolved: payload.locationsResolved,
          backend: payload.backend,
        });
        perfLog("server.lsp.definition", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          line,
          character,
          locationCount: result.locations.length,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        res.json(payload);
        return;
      } catch (error) {
        perfLog("server.lsp.definition.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          line,
          character,
          fallbackReason: "agent-lspDefinition-failed",
          message: error instanceof Error ? error.message : "agent lsp definition failed",
        });
      }
    }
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
    perfLog("server.lsp.definition", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      line,
      character,
      locationCount: locations.length,
      elapsedMs: Date.now() - startedAt,
      backend: "pyright",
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
  if (!isPythonRemotePath(remotePath)) {
    res.json({ ok: true, items: [], backend: "unsupported" });
    return;
  }

  try {
    const startedAt = Date.now();
    const envForFile = await resolveProjectEnvironment(selected, remotePath, content ?? undefined);
    if (isRemoteAgentLspEnabled() && envForFile.defaultWorkspacePath) {
      try {
        const result = await completionViaRemoteAgent(selected, envForFile.defaultWorkspacePath, remotePath, {
          line,
          character,
        });
        perfLog("server.lsp.completion", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          line,
          character,
          itemCount: result.items.length,
          elapsedMs: Date.now() - startedAt,
          backend: "agent",
        });
        res.json({
          ok: true,
          items: result.items,
          backend: "agent",
        });
        return;
      } catch (error) {
        perfLog("server.lsp.completion.agentFallback", {
          environmentId: envForFile.id,
          hostAlias: selected.hostAlias,
          remotePath,
          workspacePath: envForFile.defaultWorkspacePath,
          line,
          character,
          fallbackReason: "agent-lspCompletion-failed",
          message: error instanceof Error ? error.message : "agent lsp completion failed",
        });
      }
    }
    const session = lspSessions.getSession(envForFile);
    const items = await retryOnTimeout(
      () => session.completion(remotePath, { line, character }),
      LSP_COMPLETION_TIMEOUT_MS,
      "LSP completion",
    );
    perfLog("server.lsp.completion", {
      environmentId: envForFile.id,
      hostAlias: selected.hostAlias,
      remotePath,
      line,
      character,
      itemCount: items.length,
      elapsedMs: Date.now() - startedAt,
      backend: "pyright",
    });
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
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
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
      terminalId: terminalId || null,
      via: isRemoteAgentTerminalEnabled() ? "agent-first" : "legacy",
    });
    try {
      const result = isRemoteAgentTerminalEnabled()
        ? await execTerminalViaRemoteAgent(selected, terminalId, command, cwd)
        : await runRemoteShellCommand(selected, command, cwd);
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
        terminalId: "sessionId" in result ? result.sessionId : terminalId || null,
        via: "sessionId" in result ? "agent" : "legacy",
      });
      res.json({
        ok: true,
        output: result.output,
        cwd: result.cwd,
        exitCode: result.exitCode,
        mutates,
        refreshDirectories,
        terminalId: "sessionId" in result ? result.sessionId : terminalId || null,
      });
    } catch (error) {
      if (isRemoteAgentTerminalEnabled()) {
        perfLog("server.terminal.exec.agentFallback", {
          environmentId: selected.id,
          hostAlias: selected.hostAlias,
          cwd,
          command,
          terminalId: terminalId || null,
          elapsedMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : "remote agent terminal execution failed",
        });
        try {
          const fallbackResult = await runRemoteShellCommand(selected, command, cwd);
          const mutates = commandLikelyMutatesFilesystem(command);
          const refreshDirectories = mutates ? inferMutationDirectories(command, cwd, fallbackResult.cwd) : [];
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
            nextCwd: fallbackResult.cwd,
            exitCode: fallbackResult.exitCode,
            mutates,
            refreshDirectories,
            elapsedMs: Date.now() - startedAt,
            command,
            terminalId: terminalId || null,
            via: "legacy-fallback",
          });
          res.json({
            ok: true,
            output: fallbackResult.output,
            cwd: fallbackResult.cwd,
            exitCode: fallbackResult.exitCode,
            mutates,
            refreshDirectories,
            terminalId: terminalId || null,
          });
          return;
        } catch (fallbackError) {
          perfLog("server.terminal.exec.fallbackError", {
            environmentId: selected.id,
            hostAlias: selected.hostAlias,
            cwd,
            command,
            terminalId: terminalId || null,
            elapsedMs: Date.now() - startedAt,
            message: fallbackError instanceof Error ? fallbackError.message : "legacy terminal execution failed",
          });
        }
      }
      perfLog("server.terminal.exec.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        cwd,
        command,
        terminalId: terminalId || null,
        elapsedMs: Date.now() - startedAt,
        message: error instanceof Error ? error.message : "terminal command execution failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal command execution failed",
      });
    }
  });

  app.post("/api/environments/:id/terminal/create", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const cwd = typeof req.body?.cwd === "string" ? req.body.cwd : selected.defaultWorkspacePath || "/";
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
    if (!isRemoteAgentTerminalEnabled()) {
      res.json({
        ok: true,
        terminalId,
        cwd,
        created: false,
        via: "legacy",
      });
      return;
    }
    try {
      const startedAt = Date.now();
      const result = await createTerminalViaRemoteAgent(selected, terminalId, cwd);
      perfLog("server.terminal.create", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId: result.sessionId,
        cwd,
        nextCwd: result.cwd,
        created: result.created,
        state: result.state,
        elapsedMs: Date.now() - startedAt,
        backend: "agent",
      });
      res.json({
        ok: true,
        terminalId: result.sessionId,
        cwd: result.cwd,
        created: result.created,
        historySize: result.historySize,
        outputCursor: result.outputCursor,
        completedCursor: result.completedCursor,
        state: result.state,
        lastError: result.lastError,
        via: "agent",
      });
    } catch (error) {
      perfLog("server.terminal.create.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId: terminalId || null,
        cwd,
        message: error instanceof Error ? error.message : "terminal create failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal create failed",
      });
    }
  });

  app.post("/api/environments/:id/terminal/input", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
    const command = typeof req.body?.command === "string" ? req.body.command : "";
    if (!terminalId || !command) {
      res.status(400).json({ ok: false, message: "terminalId and command are required" });
      return;
    }
    if (!isRemoteAgentTerminalEnabled()) {
      res.status(400).json({ ok: false, message: "streaming terminal is not enabled" });
      return;
    }
    try {
      const startedAt = Date.now();
      const result = await writeTerminalInputViaRemoteAgent(selected, terminalId, command);
      perfLog("server.terminal.input", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId: result.sessionId,
        command,
        token: result.token,
        accepted: result.accepted,
        pendingCommandCount: result.pendingCommandCount,
        elapsedMs: Date.now() - startedAt,
      });
      res.json({
        ok: true,
        terminalId: result.sessionId,
        token: result.token,
        accepted: result.accepted,
        pendingCommandCount: result.pendingCommandCount,
      });
    } catch (error) {
      perfLog("server.terminal.input.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId,
        command,
        message: error instanceof Error ? error.message : "terminal input failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal input failed",
      });
    }
  });

  app.post("/api/environments/:id/terminal/read", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
    const outputCursor = Number.isFinite(Number(req.body?.outputCursor)) ? Number(req.body.outputCursor) : 0;
    const completedCursor = Number.isFinite(Number(req.body?.completedCursor)) ? Number(req.body.completedCursor) : 0;
    if (!terminalId) {
      res.status(400).json({ ok: false, message: "terminalId is required" });
      return;
    }
    if (!isRemoteAgentTerminalEnabled()) {
      res.status(400).json({ ok: false, message: "streaming terminal is not enabled" });
      return;
    }
    try {
      const startedAt = Date.now();
      const result = await readTerminalViaRemoteAgent(selected, terminalId, outputCursor, completedCursor);
      perfLog("server.terminal.read", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId: result.sessionId,
        outputCursor,
        completedCursor,
        nextOutputCursor: result.outputCursor,
        nextCompletedCursor: result.completedCursor,
        outputLength: result.output.length,
        completionCount: result.completed.length,
        closed: result.closed,
        elapsedMs: Date.now() - startedAt,
      });
      res.json({
        ok: true,
        terminalId: result.sessionId,
        output: result.output,
        outputCursor: result.outputCursor,
        completedCursor: result.completedCursor,
        completed: result.completed,
        closed: result.closed,
        exitCode: result.exitCode,
        cwd: result.cwd,
        state: result.state,
        lastError: result.lastError,
      });
    } catch (error) {
      perfLog("server.terminal.read.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        terminalId,
        outputCursor,
        completedCursor,
        message: error instanceof Error ? error.message : "terminal read failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal read failed",
      });
    }
  });

  app.get("/api/environments/:id/terminal/stream", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const terminalId = typeof req.query?.terminalId === "string" ? req.query.terminalId : "";
    let outputCursor = Number.isFinite(Number(req.query?.outputCursor)) ? Number(req.query.outputCursor) : 0;
    let completedCursor = Number.isFinite(Number(req.query?.completedCursor)) ? Number(req.query.completedCursor) : 0;
    if (!terminalId) {
      res.status(400).json({ ok: false, message: "terminalId is required" });
      return;
    }
    if (!isRemoteAgentTerminalEnabled()) {
      res.status(400).json({ ok: false, message: "streaming terminal is not enabled" });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    if (isRemoteAgentEnabled()) {
      const subscription = await subscribeTerminalViaRemoteAgent(selected, terminalId, outputCursor, completedCursor);
      writeSseMessage(res, "ready", {
        ok: true,
        terminalId: subscription.terminalId,
        outputCursor: subscription.outputCursor,
        completedCursor: subscription.completedCursor,
        cwd: subscription.cwd,
        state: subscription.state,
        lastError: subscription.lastError,
      });
      outputCursor = subscription.outputCursor;
      completedCursor = subscription.completedCursor;
      if (subscription.output || (Array.isArray(subscription.completed) && subscription.completed.length) || subscription.closed) {
        writeSseMessage(res, "update", {
          ok: true,
          terminalId: subscription.terminalId,
          output: subscription.output,
          outputCursor: subscription.outputCursor,
          completedCursor: subscription.completedCursor,
          completed: subscription.completed,
          closed: subscription.closed,
          exitCode: subscription.exitCode,
          cwd: subscription.cwd,
          state: subscription.state,
          lastError: subscription.lastError,
        });
      }
      let closed = false;
      let lastHeartbeatAt = Date.now();
      let cursor = subscription.cursor;
      const interval = setInterval(() => {
        void (async () => {
          if (closed) {
            return;
          }
          try {
            const payload = await readAgentEventsViaRemoteAgent(selected, cursor);
            cursor = payload.cursor;
            const relevant = (payload.events || []).filter(
              (event) => event.terminalId === terminalId && event.type.startsWith("terminal."),
            );
            if (relevant.length) {
              const latestEvent = relevant[relevant.length - 1];
              const hasDirectDelta =
                typeof latestEvent.outputCursor === "number" &&
                typeof latestEvent.completedCursor === "number" &&
                Array.isArray(latestEvent.completed);
              const directOutputCursor = typeof latestEvent.outputCursor === "number" ? latestEvent.outputCursor : 0;
              const directCompletedCursor =
                typeof latestEvent.completedCursor === "number" ? latestEvent.completedCursor : 0;
              const result = hasDirectDelta
                ? {
                    sessionId: latestEvent.terminalId || terminalId,
                    output: latestEvent.output || "",
                    outputCursor: directOutputCursor,
                    completedCursor: directCompletedCursor,
                    completed: latestEvent.completed,
                    closed: Boolean(latestEvent.closed),
                    exitCode: latestEvent.exitCode,
                    cwd: latestEvent.cwd || "",
                    state: latestEvent.state || (latestEvent.closed ? "closed" : "ready"),
                    lastError: latestEvent.lastError || "",
                  }
                : await readTerminalViaRemoteAgent(selected, terminalId, outputCursor, completedCursor);
              outputCursor = result.outputCursor;
              completedCursor = result.completedCursor;
              writeSseMessage(res, "update", {
                ok: true,
                terminalId: result.sessionId,
                output: result.output,
                outputCursor: result.outputCursor,
                completedCursor: result.completedCursor,
                completed: result.completed,
                closed: result.closed,
                exitCode: result.exitCode,
                cwd: result.cwd,
                state: result.state,
                lastError: result.lastError,
              });
              lastHeartbeatAt = Date.now();
              perfLog("server.terminal.stream.event", {
                environmentId: selected.id,
                hostAlias: selected.hostAlias,
                terminalId,
                eventCount: relevant.length,
                eventTypes: relevant.map((event) => event.type),
              });
              if (result.closed) {
                closed = true;
                clearInterval(interval);
                res.end();
              }
            } else if (Date.now() - lastHeartbeatAt >= 15000) {
              res.write(": keepalive\n\n");
              lastHeartbeatAt = Date.now();
            }
          } catch (error) {
            writeSseMessage(res, "error", {
              ok: false,
              terminalId,
              message: error instanceof Error ? error.message : "terminal stream failed",
            });
            closed = true;
            clearInterval(interval);
            res.end();
          }
        })();
      }, 200);
      interval.unref?.();
      req.on("close", () => {
        closed = true;
        clearInterval(interval);
      });
      return;
    }

    writeSseMessage(res, "ready", {
      ok: true,
      terminalId,
      outputCursor,
      completedCursor,
    });

    let closed = false;
    let lastHeartbeatAt = Date.now();
    const pump = async () => {
      if (closed) {
        return;
      }
      try {
        const result = await readTerminalViaRemoteAgent(selected, terminalId, outputCursor, completedCursor);
        const hasDelta = Boolean(result.output) || (Array.isArray(result.completed) && result.completed.length > 0);
        const cursorChanged = result.outputCursor !== outputCursor || result.completedCursor !== completedCursor;
        outputCursor = result.outputCursor;
        completedCursor = result.completedCursor;
        if (hasDelta || cursorChanged || result.closed) {
          writeSseMessage(res, "update", {
            ok: true,
            terminalId: result.sessionId,
            output: result.output,
            outputCursor: result.outputCursor,
            completedCursor: result.completedCursor,
            completed: result.completed,
            closed: result.closed,
            exitCode: result.exitCode,
            cwd: result.cwd,
            state: result.state,
            lastError: result.lastError,
          });
          lastHeartbeatAt = Date.now();
        } else if (Date.now() - lastHeartbeatAt >= 15000) {
          res.write(": keepalive\n\n");
          lastHeartbeatAt = Date.now();
        }
        if (result.closed) {
          closed = true;
          res.end();
        }
      } catch (error) {
        writeSseMessage(res, "error", {
          ok: false,
          terminalId,
          message: error instanceof Error ? error.message : "terminal stream failed",
        });
        closed = true;
        res.end();
      }
    };

    const interval = setInterval(() => {
      void pump();
    }, 150);
    interval.unref?.();
    void pump();

    req.on("close", () => {
      closed = true;
      clearInterval(interval);
    });
  });

  app.post("/api/environments/:id/terminal/close", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
    if (!terminalId || !isRemoteAgentTerminalEnabled()) {
      res.json({ ok: true, terminalId, existed: false, via: "legacy" });
      return;
    }
    try {
      const result = await closeTerminalViaRemoteAgent(selected, terminalId);
      res.json({ ok: true, terminalId: result.sessionId, existed: result.existed, via: "agent" });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal close failed",
      });
    }
  });

  app.post("/api/environments/:id/terminal/resize", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId : "";
    const rows = Number.isFinite(Number(req.body?.rows)) ? Number(req.body.rows) : 24;
    const cols = Number.isFinite(Number(req.body?.cols)) ? Number(req.body.cols) : 80;
    if (!terminalId) {
      res.status(400).json({ ok: false, message: "terminalId is required" });
      return;
    }
    if (!isRemoteAgentTerminalEnabled()) {
      res.json({ ok: true, terminalId, rows, cols, via: "legacy" });
      return;
    }
    try {
      const result = await resizeTerminalViaRemoteAgent(selected, terminalId, rows, cols);
      res.json({
        ok: true,
        terminalId: result.sessionId,
        rows: result.rows,
        cols: result.cols,
        state: result.state,
        lastError: result.lastError,
        via: "agent",
      });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "terminal resize failed",
      });
    }
  });

  function sendTerminalSocketMessage(socket: WebSocket, payload: Record<string, unknown>): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    socket.send(JSON.stringify(payload));
  }

  terminalSocketServer.on("connection", (socket, req) => {
    let closed = false;
    let interval: NodeJS.Timeout | null = null;

    const closeSocket = () => {
      if (closed) {
        return;
      }
      closed = true;
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
    };

    void (async () => {
      const requestUrl = new URL(req.url || "/", "http://localhost");
      const environmentId = requestUrl.searchParams.get("environmentId") || "";
      const terminalId = requestUrl.searchParams.get("terminalId") || "";
      const cwd = requestUrl.searchParams.get("cwd") || "/";
      const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === environmentId));
      if (!selected) {
        sendTerminalSocketMessage(socket, { type: "error", message: "environment not found" });
        closeSocket();
        return;
      }
      if (!terminalId) {
        sendTerminalSocketMessage(socket, { type: "error", message: "terminalId is required" });
        closeSocket();
        return;
      }
      if (!isRemoteAgentTerminalEnabled()) {
        sendTerminalSocketMessage(socket, { type: "error", message: "remote agent terminal is not enabled" });
        closeSocket();
        return;
      }

      try {
        const created = await createTerminalViaRemoteAgent(selected, terminalId, cwd);
        let outputCursor = created.outputCursor ?? 0;
        let completedCursor = created.completedCursor ?? 0;
        sendTerminalSocketMessage(socket, {
          type: "ready",
          terminalId: created.sessionId,
          cwd: created.cwd,
          outputCursor,
          completedCursor,
          state: created.state,
          lastError: created.lastError,
        });

        const pump = async () => {
          if (closed) {
            return;
          }
          try {
            const result = await readTerminalViaRemoteAgent(selected, terminalId, outputCursor, completedCursor);
            const hasDelta = Boolean(result.output) || (Array.isArray(result.completed) && result.completed.length > 0);
            const cursorChanged = result.outputCursor !== outputCursor || result.completedCursor !== completedCursor;
            outputCursor = result.outputCursor;
            completedCursor = result.completedCursor;
            if (hasDelta || cursorChanged || result.closed) {
              sendTerminalSocketMessage(socket, {
                type: "output",
                terminalId: result.sessionId,
                data: result.output,
                outputCursor: result.outputCursor,
                completedCursor: result.completedCursor,
                completed: result.completed,
                cwd: result.cwd,
                state: result.state,
                lastError: result.lastError,
                closed: result.closed,
                exitCode: result.exitCode,
              });
            }
            if (result.closed) {
              closeSocket();
            }
          } catch (error) {
            sendTerminalSocketMessage(socket, {
              type: "error",
              terminalId,
              message: error instanceof Error ? error.message : "terminal websocket read failed",
            });
            closeSocket();
          }
        };

        interval = setInterval(() => {
          void pump();
        }, 100);
        interval.unref?.();
        void pump();

        socket.on("message", (rawMessage) => {
          void (async () => {
            try {
              const payload = JSON.parse(String(rawMessage || "{}")) as {
                type?: string;
                data?: string;
                rows?: number;
                cols?: number;
              };
              if (payload.type === "input" && typeof payload.data === "string") {
                await writeTerminalDataViaRemoteAgent(selected, terminalId, payload.data);
                return;
              }
              if (payload.type === "resize") {
                const rows = Number.isFinite(Number(payload.rows)) ? Number(payload.rows) : 24;
                const cols = Number.isFinite(Number(payload.cols)) ? Number(payload.cols) : 80;
                const resized = await resizeTerminalViaRemoteAgent(selected, terminalId, rows, cols);
                sendTerminalSocketMessage(socket, {
                  type: "resized",
                  terminalId: resized.sessionId,
                  rows: resized.rows,
                  cols: resized.cols,
                  state: resized.state,
                  lastError: resized.lastError,
                });
                return;
              }
              if (payload.type === "ping") {
                sendTerminalSocketMessage(socket, { type: "pong", terminalId });
              }
            } catch (error) {
              sendTerminalSocketMessage(socket, {
                type: "error",
                terminalId,
                message: error instanceof Error ? error.message : "terminal websocket message failed",
              });
            }
          })();
        });

        socket.on("close", () => {
          closeSocket();
        });
        socket.on("error", () => {
          closeSocket();
        });
      } catch (error) {
        sendTerminalSocketMessage(socket, {
          type: "error",
          terminalId,
          message: error instanceof Error ? error.message : "terminal websocket init failed",
        });
        closeSocket();
      }
    })();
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
      const invalidatedPaths = invalidateDirectoryCacheForChange(selected.id, remotePath);
      perfLog("server.file.delete", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        invalidatedPaths,
      });
      res.json({ ok: true });
    } catch (error) {
      perfLog("server.file.delete.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        message: error instanceof Error ? error.message : "file deletion failed",
      });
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
      const invalidatedPaths = invalidateDirectoryCacheForChange(selected.id, remotePath);
      perfLog("server.directory.delete", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        invalidatedPaths,
      });
      res.json({ ok: true });
    } catch (error) {
      perfLog("server.directory.delete.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        message: error instanceof Error ? error.message : "directory deletion failed",
      });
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
      const invalidatedPaths = invalidateDirectoryCacheForChange(selected.id, remotePath);
      perfLog("server.directory.create", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        invalidatedPaths,
      });
      res.json({ ok: true });
    } catch (error) {
      perfLog("server.directory.create.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        remotePath,
        message: error instanceof Error ? error.message : "directory creation failed",
      });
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

  app.get("/api/environments/:id/agent/status", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    try {
      const [health, stats] = await Promise.all([
        getRemoteAgentHealth(selected),
        getRemoteAgentStats(selected),
      ]);
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        health,
        stats,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "remote agent status failed";
      perfLog("server.agent.status.offline", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        message,
      });
      res.json(buildOfflineAgentSnapshot(selected, message));
    }
  });

  app.get("/api/environments/:id/agent/log-level", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    try {
      const result = await getRemoteAgentLogLevel(selected);
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        ...result,
      });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "remote agent log level failed",
      });
    }
  });

  app.get("/api/environments/:id/agent/ping", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    try {
      const health = await pingRemoteAgent(selected);
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        health,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "remote agent ping failed";
      perfLog("server.agent.ping.offline", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        message,
      });
      const snapshot = buildOfflineAgentSnapshot(selected, message);
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        health: snapshot.health,
      });
    }
  });

  app.post("/api/environments/:id/agent/log-level", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    const level = typeof req.body?.level === "string" ? req.body.level : "";
    if (!level) {
      res.status(400).json({ ok: false, message: "level is required" });
      return;
    }
    try {
      const result = await setRemoteAgentLogLevel(
        selected,
        level as "error" | "warn" | "info" | "debug",
      );
      perfLog("server.agent.logLevel", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        level: result.level,
      });
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        ...result,
      });
    } catch (error) {
      perfLog("server.agent.logLevel.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        requestedLevel: level,
        message: error instanceof Error ? error.message : "remote agent log level update failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "remote agent log level update failed",
      });
    }
  });

  app.post("/api/environments/:id/agent/shutdown", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }
    try {
      const existed = await shutdownRemoteAgent(selected, "api shutdown requested");
      perfLog("server.agent.shutdown", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        existed,
      });
      res.json({
        ok: true,
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        existed,
      });
    } catch (error) {
      perfLog("server.agent.shutdown.error", {
        environmentId: selected.id,
        hostAlias: selected.hostAlias,
        message: error instanceof Error ? error.message : "remote agent shutdown failed",
      });
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "remote agent shutdown failed",
      });
    }
  });

  app.get("/api/environments/:id/agent/stream", async (req, res) => {
    const selected = resolveEnvironmentRecord(loadEnvironmentRegistry().find((item) => item.id === req.params.id));
    if (!selected) {
      res.status(404).json({ ok: false, message: "environment not found" });
      return;
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    let lastPayloadText = "";
    let lastHeartbeatAt = Date.now();
    const buildPayload = async () => {
      try {
        const [health, stats] = await Promise.all([
          getRemoteAgentHealth(selected),
          getRemoteAgentStats(selected),
        ]);
        return {
          ok: true,
          environmentId: selected.id,
          hostAlias: selected.hostAlias,
          health,
          stats,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "remote agent stream snapshot failed";
        perfLog("server.agent.stream.offline", {
          environmentId: selected.id,
          hostAlias: selected.hostAlias,
          message,
        });
        return buildOfflineAgentSnapshot(selected, message);
      }
    };

    const initialPayload = await buildPayload();
    writeSseMessage(res, "ready", initialPayload);
    lastPayloadText = JSON.stringify(initialPayload);
    lastHeartbeatAt = Date.now();
    let cursor = (await getAgentEventCursorViaRemoteAgent(selected)).cursor;

    const interval = setInterval(() => {
      void (async () => {
        if (closed) {
          return;
        }
        try {
          const eventPayload = await readAgentEventsViaRemoteAgent(selected, cursor);
          cursor = eventPayload.cursor;
          const relevant = (eventPayload.events || []).filter(
            (event) =>
              event.type === "agent.status" ||
              event.type.startsWith("terminal.") ||
              event.type.startsWith("lsp.") ||
              event.type === "agent.warn" ||
              event.type === "agent.error",
          );
          if (relevant.length) {
            const latestStatusEvent = [...relevant].reverse().find(
              (event) => event.type === "agent.status" && event.health && event.stats,
            );
            const payload = latestStatusEvent?.health && latestStatusEvent?.stats
              ? {
                  ok: true,
                  environmentId: selected.id,
                  hostAlias: selected.hostAlias,
                  health: latestStatusEvent.health,
                  stats: latestStatusEvent.stats,
                }
              : await buildPayload();
            const nextPayloadText = JSON.stringify(payload);
            if (nextPayloadText !== lastPayloadText) {
              writeSseMessage(res, "update", payload);
              lastPayloadText = nextPayloadText;
              lastHeartbeatAt = Date.now();
              perfLog("server.agent.stream.event", {
                environmentId: selected.id,
                hostAlias: selected.hostAlias,
                eventCount: relevant.length,
                eventTypes: relevant.map((event) => event.type),
                streamMode: latestStatusEvent ? "agent-status-event" : "rebuild-snapshot",
              });
            }
          } else if (Date.now() - lastHeartbeatAt >= 15000) {
            res.write(": keepalive\n\n");
            lastHeartbeatAt = Date.now();
          }
        } catch (error) {
          writeSseMessage(res, "error", {
            ok: false,
            environmentId: selected.id,
            hostAlias: selected.hostAlias,
            message: error instanceof Error ? error.message : "remote agent stream failed",
          });
          closed = true;
          clearInterval(interval);
          res.end();
        }
      })();
    }, 250);
    interval.unref?.();

    req.on("close", () => {
      closed = true;
      clearInterval(interval);
    });
  });

  app.get("/api/remote-agent/stats", async (_req, res) => {
    try {
      const stats = await getLocalRemoteAgentStats();
      res.json({ ok: true, stats });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "remote agent stats failed",
      });
    }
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
  app.get("/api/server/stats", async (_req, res) => {
    try {
      const remoteAgent = await getLocalRemoteAgentStats();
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
        remoteAgent,
      };
      res.json({ ok: true, stats });
    } catch (error) {
      res.status(500).json({
        ok: false,
        message: error instanceof Error ? error.message : "server stats failed",
      });
    }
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





  let remoteAgentShutdownStarted = false;
  async function shutdownRemoteAgents(reason: string): Promise<void> {
    if (remoteAgentShutdownStarted) {
      return;
    }
    remoteAgentShutdownStarted = true;
    try {
      await disposeAllRemoteAgents(reason);
    } catch (error) {
      perfLog("server.shutdown.remoteAgentError", {
        reason,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  process.once("SIGINT", () => {
    void shutdownRemoteAgents("SIGINT").finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdownRemoteAgents("SIGTERM").finally(() => process.exit(0));
  });
  process.once("beforeExit", () => {
    void shutdownRemoteAgents("beforeExit");
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const requestUrl = new URL(req.url || "/", "http://localhost");
    if (requestUrl.pathname !== "/ws/terminal") {
      socket.destroy();
      return;
    }
    terminalSocketServer.handleUpgrade(req, socket, head, (webSocket) => {
      terminalSocketServer.emit("connection", webSocket, req);
    });
  });

  httpServer.listen(port, () => {
    console.log(`Remote IDE prototype listening on http://localhost:${port}`);
  });

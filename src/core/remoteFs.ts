import { FileEntry, SFTPWrapper } from "ssh2";
import { perfLog } from "./perfLog";
import { acquireSshLease, environmentCacheKey, execSshCommand, releaseSshLease, SshLease, trimLogText } from "./sshSessionPool";
import { EnvironmentRecord, RemoteFileMetadata, RemoteFileWriteResult, RemoteTextFile } from "./types";
import {
  createDirectoryViaRemoteAgent,
  deleteDirectoryViaRemoteAgent,
  deleteFileViaRemoteAgent,
  isRemoteAgentEnabled,
  listDirectoryViaRemoteAgent,
  pathExistsViaRemoteAgent,
  readFileViaRemoteAgent,
  statPathViaRemoteAgent,
  writeFileViaRemoteAgent,
} from "./remoteAgent";

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  childEntryCount?: number | null;
  detailsLoaded?: boolean;
}

export interface ListRemoteDirectoryOptions {
  includeFileSizes?: boolean;
  includeChildDirCounts?: boolean;
  childDirCountLimit?: number;
  maxChildDirCountProbes?: number;
}

interface SftpSession {
  lease: SshLease;
  sftp: SFTPWrapper;
  idleTimer?: NodeJS.Timeout;
  createdAt: number;
  lastUsedAt: number;
}

const SFTP_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SFTP_IDLE_TIMEOUT_MS ?? "900000", 10);
const REMOTE_TEXT_FAST_PATH_MAX_BYTES = Number.parseInt(
  process.env.REMOTE_IDE_REMOTE_TEXT_FAST_PATH_MAX_BYTES ?? "1048576",
  10,
);
const sftpSessionCache = new Map<string, Promise<SftpSession>>();

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function disposeCachedSession(cacheKey: string, session: SftpSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
  sftpSessionCache.delete(cacheKey);
  perfLog("remoteFs.connectSftp.idleDispose", {
    cacheKey,
    idleTimeoutMs: SFTP_IDLE_TIMEOUT_MS,
    lifetimeMs: Date.now() - session.createdAt,
  });
}

function scheduleSessionDisposal(environment: EnvironmentRecord, cacheKey: string, session: SftpSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    disposeCachedSession(cacheKey, session);
    void releaseSshLease(environment, session.lease, {
      idleTimeoutMs: SFTP_IDLE_TIMEOUT_MS,
      logLabel: "shared-sftp",
    });
  }, SFTP_IDLE_TIMEOUT_MS);
  session.idleTimer.unref?.();
}

async function connectSftp(
  environment: EnvironmentRecord,
  timeoutMs = 8000,
): Promise<{ lease: SshLease; sftp: SFTPWrapper }> {
  const cacheKey = environmentCacheKey(environment);
  const cached = sftpSessionCache.get(cacheKey);
  if (cached) {
    return cached.then((session) => {
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      const idleForMs = Date.now() - session.lastUsedAt;
      session.lastUsedAt = Date.now();
      perfLog("remoteFs.connectSftp.reuse", {
        hostAlias: environment.hostAlias,
        hostName: environment.hostName,
        idleForMs,
        port: environment.port,
        user: environment.user,
      });
      return {
        lease: session.lease,
        sftp: session.sftp,
      };
    });
  }

  const pending = new Promise<SftpSession>((resolve, reject) => {
    const startedAt = Date.now();
    void (async () => {
      let lease: SshLease | null = null;
      try {
        lease = await acquireSshLease(environment, {
          idleTimeoutMs: SFTP_IDLE_TIMEOUT_MS,
          logLabel: "shared-sftp",
          readyTimeoutMs: timeoutMs,
        });
        lease.conn.sftp((error, sftp) => {
          if (error || !sftp || !lease) {
            sftpSessionCache.delete(cacheKey);
            perfLog("remoteFs.connectSftp.error", {
              hostAlias: environment.hostAlias,
              hostName: environment.hostName,
              port: environment.port,
              user: environment.user,
              elapsedMs: Date.now() - startedAt,
              stage: "sftp",
              message: error?.message ?? "failed to initialize sftp",
            });
            if (lease) {
              void releaseSshLease(environment, lease, {
                idleTimeoutMs: SFTP_IDLE_TIMEOUT_MS,
                logLabel: "shared-sftp",
              });
            }
            reject(error ?? new Error("failed to initialize sftp"));
            return;
          }
          const session: SftpSession = {
            lease,
            sftp,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          };
          perfLog("remoteFs.connectSftp", {
            hostAlias: environment.hostAlias,
            hostName: environment.hostName,
            port: environment.port,
            user: environment.user,
            elapsedMs: Date.now() - startedAt,
          });
          resolve(session);
        });
      } catch (error) {
        sftpSessionCache.delete(cacheKey);
        perfLog("remoteFs.connectSftp.error", {
          hostAlias: environment.hostAlias,
          hostName: environment.hostName,
          port: environment.port,
          user: environment.user,
          elapsedMs: Date.now() - startedAt,
          stage: "connect",
          message: error instanceof Error ? error.message : String(error),
        });
        reject(error);
      }
    })();
  });

  sftpSessionCache.set(cacheKey, pending);
  return pending.then((session) => ({
    lease: session.lease,
    sftp: session.sftp,
  }));
}

function attrsToMetadata(attrs: { size?: number; mtime?: number }): RemoteFileMetadata {
  return {
    size: attrs.size ?? 0,
    modifiedTimeMs: typeof attrs.mtime === "number" ? attrs.mtime * 1000 : undefined,
  };
}

function joinRemotePath(parent: string, name: string): string {
  if (parent === "/") {
    return `/${name}`;
  }
  return `${parent.replace(/\/+$/, "")}/${name}`;
}

function mapFileEntry(basePath: string, entry: FileEntry, options: ListRemoteDirectoryOptions = {}): RemoteDirectoryEntry {
  const mode = entry.attrs.mode ?? 0;
  const isDirectory = (mode & 0o040000) === 0o040000;
  const includeFileSizes = options.includeFileSizes ?? false;
  return {
    name: entry.filename,
    path: joinRemotePath(basePath, entry.filename),
    isDirectory,
    size: includeFileSizes ? entry.attrs.size : 0,
    childEntryCount: null,
    detailsLoaded: includeFileSizes,
  };
}

async function finalizeSftpUse(
  environment: EnvironmentRecord,
  lease: SshLease,
): Promise<void> {
  const cacheKey = environmentCacheKey(environment);
  const session = await sftpSessionCache.get(cacheKey);
  if (session?.lease.conn === lease.conn) {
    scheduleSessionDisposal(environment, cacheKey, session);
  } else {
    await releaseSshLease(environment, lease, {
      idleTimeoutMs: SFTP_IDLE_TIMEOUT_MS,
      logLabel: "shared-sftp",
    });
  }
}

async function tryListRemoteDirectoryViaExec(
  environment: EnvironmentRecord,
  remotePath: string,
  options: ListRemoteDirectoryOptions = {},
): Promise<{ entries: RemoteDirectoryEntry[]; childDirCountsComplete: boolean } | null> {
  const startedAt = Date.now();
  const includeFileSizes = options.includeFileSizes ?? false;
  const includeChildDirCounts = options.includeChildDirCounts ?? false;
  const childDirCountLimit = Math.max(1, options.childDirCountLimit ?? 100);
  const maxChildDirCountProbes = Math.max(0, options.maxChildDirCountProbes ?? Number.MAX_SAFE_INTEGER);
  const command = [
    "python - <<'PY'",
    "import json",
    "import os",
    `path = ${shellEscape(remotePath)}`,
    `include_file_sizes = ${includeFileSizes ? "True" : "False"}`,
    `include_child_dir_counts = ${includeChildDirCounts ? "True" : "False"}`,
    `child_dir_count_limit = ${childDirCountLimit}`,
    `max_child_dir_count_probes = ${maxChildDirCountProbes}`,
    "child_dir_count_probes = 0",
    "child_dir_counts_complete = True",
    "entries = []",
    "with os.scandir(path) as iterator:",
    "    for entry in iterator:",
    "        if entry.name in ('.', '..'):",
    "            continue",
    "        full_path = os.path.join(path.rstrip('/'), entry.name) if path != '/' else '/' + entry.name",
    "        try:",
    "            is_directory = bool(entry.is_dir(follow_symlinks=False))",
    "        except OSError:",
    "            is_directory = False",
    "        size = 0",
    "        if include_file_sizes and not is_directory:",
    "            try:",
    "                stat_result = entry.stat(follow_symlinks=False)",
    "                size = int(stat_result.st_size)",
    "            except OSError:",
    "                size = 0",
    "        child_entry_count = None",
    "        if include_child_dir_counts and is_directory:",
    "            if child_dir_count_probes < max_child_dir_count_probes:",
    "                count = 0",
    "                try:",
    "                    with os.scandir(full_path) as child_iterator:",
    "                        for child_entry in child_iterator:",
    "                            if child_entry.name in ('.', '..'):",
    "                                continue",
    "                            count += 1",
    "                            if count > child_dir_count_limit:",
    "                                break",
    "                    child_entry_count = count",
    "                    child_dir_count_probes += 1",
    "                except OSError:",
    "                    child_entry_count = None",
    "            else:",
    "                child_dir_counts_complete = False",
    "        entries.append({",
    "            'name': entry.name,",
    "            'path': full_path,",
    "            'isDirectory': is_directory,",
    "            'size': size,",
    "            'childEntryCount': child_entry_count,",
    "            'detailsLoaded': include_file_sizes,",
    "        })",
    "print(json.dumps({",
    "    'entries': entries,",
    "    'childDirCountsComplete': child_dir_counts_complete,",
    "}, ensure_ascii=False))",
    "PY",
  ].join("\n");

  try {
    const result = await execSshCommand(environment, command, {
      logLabel: "shared-shell",
      mode: "dir-list-fast",
      readyTimeoutMs: 15000,
    });
    const stderr = result.stderr.trim();
    if (stderr) {
      perfLog("remoteFs.readdir.fastPath.error", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        message: trimLogText(stderr),
        stage: "stderr",
      });
      return null;
    }
    const payload = JSON.parse(result.stdout) as {
      entries?: RemoteDirectoryEntry[];
      childDirCountsComplete?: boolean;
    };
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    const childDirCountsComplete = payload.childDirCountsComplete !== false;
    perfLog("remoteFs.readdir.fastPath", {
      hostAlias: environment.hostAlias,
      remotePath,
      entryCount: entries.length,
      elapsedMs: Date.now() - startedAt,
      includeFileSizes,
      includeChildDirCounts,
      maxChildDirCountProbes,
      childDirCountsComplete,
    });
    return {
      entries: entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) {
          return a.isDirectory ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      }),
      childDirCountsComplete,
    };
  } catch (error) {
    perfLog("remoteFs.readdir.fastPath.error", {
      hostAlias: environment.hostAlias,
      remotePath,
      elapsedMs: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
      stage: "exec",
    });
    return null;
  }
}

async function tryReadRemoteTextFileViaExec(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteTextFile | null> {
  const startedAt = Date.now();
  const command = [
    "python - <<'PY'",
    "import base64",
    "import json",
    "import os",
    `path = ${shellEscape(remotePath)}`,
    `limit = ${Math.max(1, REMOTE_TEXT_FAST_PATH_MAX_BYTES)}`,
    "stat_result = os.stat(path)",
    "header = {",
    "    'size': int(stat_result.st_size),",
    "    'modifiedTimeMs': int(stat_result.st_mtime * 1000),",
    "}",
    "if stat_result.st_size > limit:",
    "    header['tooLarge'] = True",
    "    print(json.dumps(header, ensure_ascii=True))",
    "else:",
    "    with open(path, 'rb') as handle:",
    "        payload = handle.read()",
    "    header['tooLarge'] = False",
    "    print(json.dumps(header, ensure_ascii=True))",
    "    print(base64.b64encode(payload).decode('ascii'))",
    "PY",
  ].join("\n");

  try {
    const result = await execSshCommand(environment, command, {
      logLabel: "shared-shell",
      mode: "file-read-fast",
      readyTimeoutMs: 15000,
    });
    const stderr = result.stderr.trim();
    if (stderr) {
      perfLog("remoteFs.readFile.fastPath.error", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        message: trimLogText(stderr),
        stage: "stderr",
      });
      return null;
    }

    const stdout = result.stdout.replace(/\r\n/g, "\n");
    const firstLineBreak = stdout.indexOf("\n");
    const headerLine = firstLineBreak >= 0 ? stdout.slice(0, firstLineBreak) : stdout;
    const payloadLine = firstLineBreak >= 0 ? stdout.slice(firstLineBreak + 1).trim() : "";
    const metadata = JSON.parse(headerLine) as RemoteFileMetadata & { tooLarge?: boolean };
    if (metadata.tooLarge) {
      perfLog("remoteFs.readFile.fastPath.skip", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        reason: "too_large",
        size: metadata.size,
      });
      return null;
    }

    const content = Buffer.from(payloadLine, "base64").toString("utf8");
    perfLog("remoteFs.readFile.fastPath", {
      hostAlias: environment.hostAlias,
      remotePath,
      elapsedMs: Date.now() - startedAt,
      size: metadata.size,
    });
    return {
      path: remotePath,
      content,
      metadata: {
        size: metadata.size,
        modifiedTimeMs: metadata.modifiedTimeMs,
      },
    };
  } catch (error) {
    perfLog("remoteFs.readFile.fastPath.error", {
      hostAlias: environment.hostAlias,
      remotePath,
      elapsedMs: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
      stage: "exec",
    });
    return null;
  }
}

export async function listRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
  options: ListRemoteDirectoryOptions = {},
): Promise<{ entries: RemoteDirectoryEntry[]; childDirCountsComplete: boolean }> {
  const startedAt = Date.now();
  const includeFileSizes = options.includeFileSizes ?? false;
  if (isRemoteAgentEnabled()) {
    try {
      const agentResult = await listDirectoryViaRemoteAgent(environment, remotePath, options);
      perfLog("remoteFs.readdir", {
        hostAlias: environment.hostAlias,
        remotePath,
        entryCount: agentResult.entries.length,
        readdirElapsedMs: Date.now() - startedAt,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
        includeFileSizes,
      });
      return agentResult;
    } catch (error) {
      perfLog("remoteFs.readdir.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-listDir-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const fastPathResult = await tryListRemoteDirectoryViaExec(environment, remotePath, options);
  if (fastPathResult) {
    perfLog("remoteFs.readdir", {
      hostAlias: environment.hostAlias,
      remotePath,
      entryCount: fastPathResult.entries.length,
      readdirElapsedMs: Date.now() - startedAt,
      totalElapsedMs: Date.now() - startedAt,
      via: "exec",
      includeFileSizes,
    });
    return fastPathResult;
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    const readdirStartedAt = Date.now();
    const entries = await new Promise<FileEntry[]>((resolve, reject) => {
      sftp.readdir(remotePath, (error, list) => {
        if (error || !list) {
          reject(error ?? new Error(`failed to read directory: ${remotePath}`));
          return;
        }
        resolve(list);
      });
    });
    perfLog("remoteFs.readdir", {
      hostAlias: environment.hostAlias,
      remotePath,
      entryCount: entries.length,
      readdirElapsedMs: Date.now() - readdirStartedAt,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
      includeFileSizes,
    });

    return {
      entries: entries
        .filter((entry) => entry.filename !== "." && entry.filename !== "..")
        .map((entry) => mapFileEntry(remotePath, entry, options))
        .sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) {
            return a.isDirectory ? -1 : 1;
          }
          return a.name.localeCompare(b.name);
        }),
      childDirCountsComplete: !options.includeChildDirCounts,
    };
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

export async function readRemoteTextFile(
  environment: EnvironmentRecord,
  remotePath: string,
  options: {
    offset?: number;
    maxBytes?: number;
  } = {},
): Promise<RemoteTextFile> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      const agentResult = await readFileViaRemoteAgent(environment, remotePath, options);
      perfLog("remoteFs.readFile", {
        hostAlias: environment.hostAlias,
        remotePath,
        size: agentResult.metadata.size,
        statElapsedMs: 0,
        readElapsedMs: Date.now() - startedAt,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
        offset: options.offset ?? 0,
        maxBytes: options.maxBytes ?? 0,
        truncated: agentResult.preview?.truncated ?? false,
      });
      return agentResult;
    } catch (error) {
      perfLog("remoteFs.readFile.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-readFile-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const fastPathResult = await tryReadRemoteTextFileViaExec(environment, remotePath);
  if (fastPathResult) {
    perfLog("remoteFs.readFile", {
      hostAlias: environment.hostAlias,
      remotePath,
      size: fastPathResult.metadata.size,
      statElapsedMs: 0,
      readElapsedMs: Date.now() - startedAt,
      totalElapsedMs: Date.now() - startedAt,
      via: "exec",
    });
    return fastPathResult;
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    const statStartedAt = Date.now();
    const metadata = await statRemotePath(environment, remotePath, sftp);
    const statElapsedMs = Date.now() - statStartedAt;
    const readStartedAt = Date.now();
    const offset = Math.max(0, options.offset ?? 0);
    const maxBytes = Math.max(0, options.maxBytes ?? 0);
    const content = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const streamOptions: { encoding: "utf8"; start?: number; end?: number } = { encoding: "utf8" };
      if (offset > 0) {
        streamOptions.start = offset;
      }
      if (maxBytes > 0) {
        streamOptions.end = Math.max(offset, offset + maxBytes - 1);
      }
      const stream = sftp.createReadStream(remotePath, streamOptions);
      stream.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.from(chunk));
      });
      stream.on("error", (error: Error) => reject(error));
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
    perfLog("remoteFs.readFile", {
      hostAlias: environment.hostAlias,
      remotePath,
      size: metadata.size,
      statElapsedMs,
      readElapsedMs: Date.now() - readStartedAt,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
      offset,
      maxBytes,
      truncated: maxBytes > 0 ? offset + Buffer.byteLength(content, "utf8") < metadata.size : false,
    });

    const bytesRead = Buffer.byteLength(content, "utf8");
    return {
      path: remotePath,
      content,
      metadata,
      preview: {
        offset,
        bytesRead,
        nextOffset: offset + bytesRead,
        truncated: maxBytes > 0 ? offset + bytesRead < metadata.size : false,
      },
    };
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

async function statRemotePath(
  environment: EnvironmentRecord,
  remotePath: string,
  existingSftp?: SFTPWrapper,
): Promise<RemoteFileMetadata> {
  const scoped = existingSftp ? null : await connectSftp(environment);
  const sftp = existingSftp ?? scoped?.sftp;
  const lease = scoped?.lease ?? null;
  try {
    const attrs = await new Promise<{ size?: number; mtime?: number }>((resolve, reject) => {
      sftp!.stat(remotePath, (error, stats) => {
        if (error || !stats) {
          reject(error ?? new Error(`failed to stat remote path: ${remotePath}`));
          return;
        }
        resolve(stats);
      });
    });
    return attrsToMetadata(attrs);
  } finally {
    if (lease) {
      await finalizeSftpUse(environment, lease);
    }
  }
}

export async function getRemoteFileMetadata(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteFileMetadata> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      const metadata = await statPathViaRemoteAgent(environment, remotePath);
      perfLog("remoteFs.stat", {
        hostAlias: environment.hostAlias,
        remotePath,
        size: metadata.size,
        modifiedTimeMs: metadata.modifiedTimeMs,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return metadata;
    } catch (error) {
      perfLog("remoteFs.stat.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-stat-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return statRemotePath(environment, remotePath);
}

export async function writeRemoteTextFile(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
): Promise<RemoteFileWriteResult> {
  if (isRemoteAgentEnabled()) {
    try {
      const startedAt = Date.now();
      const agentResult = await writeFileViaRemoteAgent(environment, remotePath, content);
      perfLog("remoteFs.writeFile", {
        hostAlias: environment.hostAlias,
        remotePath,
        bytesWritten: agentResult.bytesWritten,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return agentResult;
    } catch (error) {
      perfLog("remoteFs.writeFile.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    const bytesWritten = Buffer.byteLength(content, "utf8");
    await new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(remotePath, {
        encoding: "utf8",
        flags: "w",
      });
      stream.on("error", (error: Error) => reject(error));
      stream.on("close", () => resolve());
      stream.end(content, "utf8");
    });

    return {
      path: remotePath,
      bytesWritten,
      modifiedTimeMs: (await statRemotePath(environment, remotePath, sftp)).modifiedTimeMs,
    };
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

export async function deleteRemoteFile(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      await deleteFileViaRemoteAgent(environment, remotePath);
      perfLog("remoteFs.deleteFile", {
        hostAlias: environment.hostAlias,
        remotePath,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return;
    } catch (error) {
      perfLog("remoteFs.deleteFile.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-deleteFile-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    await new Promise<void>((resolve, reject) => {
      sftp.unlink(remotePath, (error) => {
        if (error) {
          reject(error ?? new Error(`failed to delete remote file: ${remotePath}`));
          return;
        }
        resolve();
      });
    });
    perfLog("remoteFs.deleteFile", {
      hostAlias: environment.hostAlias,
      remotePath,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
    });
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

export async function deleteRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      await deleteDirectoryViaRemoteAgent(environment, remotePath);
      perfLog("remoteFs.deleteDirectory", {
        hostAlias: environment.hostAlias,
        remotePath,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return;
    } catch (error) {
      perfLog("remoteFs.deleteDirectory.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-deleteDirectory-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    await new Promise<void>((resolve, reject) => {
      sftp.rmdir(remotePath, (error) => {
        if (error) {
          reject(error ?? new Error(`failed to delete remote directory: ${remotePath}`));
          return;
        }
        resolve();
      });
    });
    perfLog("remoteFs.deleteDirectory", {
      hostAlias: environment.hostAlias,
      remotePath,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
    });
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

export async function createRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      await createDirectoryViaRemoteAgent(environment, remotePath);
      perfLog("remoteFs.createDirectory", {
        hostAlias: environment.hostAlias,
        remotePath,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return;
    } catch (error) {
      perfLog("remoteFs.createDirectory.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-createDirectory-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(remotePath, (error) => {
        if (error) {
          reject(error ?? new Error(`failed to create remote directory: ${remotePath}`));
          return;
        }
        resolve();
      });
    });
    perfLog("remoteFs.createDirectory", {
      hostAlias: environment.hostAlias,
      remotePath,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
    });
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

export async function remotePathExists(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<boolean> {
  const startedAt = Date.now();
  if (isRemoteAgentEnabled()) {
    try {
      const exists = await pathExistsViaRemoteAgent(environment, remotePath);
      perfLog("remoteFs.exists", {
        hostAlias: environment.hostAlias,
        remotePath,
        exists,
        totalElapsedMs: Date.now() - startedAt,
        via: "agent",
      });
      return exists;
    } catch (error) {
      perfLog("remoteFs.exists.agentFallback", {
        hostAlias: environment.hostAlias,
        remotePath,
        elapsedMs: Date.now() - startedAt,
        fallbackReason: "agent-exists-failed",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const { lease, sftp } = await connectSftp(environment);
  try {
    const exists = await new Promise<boolean>((resolve, reject) => {
      sftp.stat(remotePath, (error) => {
        if (error) {
          if (error.message.includes("ENOENT") || error.message.includes("No such file")) {
            resolve(false);
            return;
          }
          reject(error);
          return;
        }
        resolve(true);
      });
    });
    perfLog("remoteFs.exists", {
      hostAlias: environment.hostAlias,
      remotePath,
      exists,
      totalElapsedMs: Date.now() - startedAt,
      via: "sftp",
    });
    return exists;
  } finally {
    await finalizeSftpUse(environment, lease);
  }
}

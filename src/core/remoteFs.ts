import { Client, FileEntry, SFTPWrapper } from "ssh2";
import { perfLog } from "./perfLog";
import { EnvironmentRecord, RemoteFileMetadata, RemoteFileWriteResult, RemoteTextFile } from "./types";

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
}

interface SftpSession {
  conn: Client;
  sftp: SFTPWrapper;
  idleTimer?: NodeJS.Timeout;
}

const SFTP_IDLE_TIMEOUT_MS = Number.parseInt(process.env.REMOTE_IDE_SFTP_IDLE_TIMEOUT_MS ?? "900000", 10);
const sftpSessionCache = new Map<string, Promise<SftpSession>>();

function environmentCacheKey(environment: EnvironmentRecord): string {
  return `${environment.user}@${environment.hostName}:${environment.port}`;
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
  });
  session.conn.end();
}

function scheduleSessionDisposal(cacheKey: string, session: SftpSession): void {
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  session.idleTimer = setTimeout(() => {
    disposeCachedSession(cacheKey, session);
  }, SFTP_IDLE_TIMEOUT_MS);
}

function connectSftp(environment: EnvironmentRecord, timeoutMs = 8000): Promise<{
  conn: Client;
  sftp: SFTPWrapper;
}> {
  const cacheKey = environmentCacheKey(environment);
  const cached = sftpSessionCache.get(cacheKey);
  if (cached) {
    return cached.then((session) => {
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
        session.idleTimer = undefined;
      }
      perfLog("remoteFs.connectSftp.reuse", {
        hostAlias: environment.hostAlias,
        hostName: environment.hostName,
        port: environment.port,
        user: environment.user,
      });
      return {
        conn: session.conn,
        sftp: session.sftp,
      };
    });
  }

  const pending = new Promise<SftpSession>((resolve, reject) => {
    const startedAt = Date.now();
    const conn = new Client();
    conn
      .on("ready", () => {
        conn.sftp((error, sftp) => {
          if (error || !sftp) {
            perfLog("remoteFs.connectSftp.error", {
              hostAlias: environment.hostAlias,
              hostName: environment.hostName,
              port: environment.port,
              user: environment.user,
              elapsedMs: Date.now() - startedAt,
              stage: "sftp",
              message: error?.message ?? "failed to initialize sftp",
            });
            conn.end();
            reject(error ?? new Error("failed to initialize sftp"));
            return;
          }
          const session: SftpSession = { conn, sftp };
          conn.on("close", () => {
            sftpSessionCache.delete(cacheKey);
            perfLog("remoteFs.connectSftp.closed", {
              hostAlias: environment.hostAlias,
              hostName: environment.hostName,
              port: environment.port,
              user: environment.user,
            });
          });
          perfLog("remoteFs.connectSftp", {
            hostAlias: environment.hostAlias,
            hostName: environment.hostName,
            port: environment.port,
            user: environment.user,
            elapsedMs: Date.now() - startedAt,
          });
          resolve(session);
        });
      })
      .on("error", (error: Error) => {
        sftpSessionCache.delete(cacheKey);
        perfLog("remoteFs.connectSftp.error", {
          hostAlias: environment.hostAlias,
          hostName: environment.hostName,
          port: environment.port,
          user: environment.user,
          elapsedMs: Date.now() - startedAt,
          stage: "connect",
          message: error.message,
        });
        reject(error);
      })
      .connect({
        host: environment.hostName,
        port: environment.port,
        username: environment.user,
        password: environment.importedPassword || undefined,
        readyTimeout: timeoutMs,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: 5000,
        keepaliveCountMax: 3,
      });
  });
  sftpSessionCache.set(cacheKey, pending);
  return pending.then((session) => ({
    conn: session.conn,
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

function mapFileEntry(basePath: string, entry: FileEntry): RemoteDirectoryEntry {
  const mode = entry.attrs.mode ?? 0;
  const isDirectory = (mode & 0o040000) === 0o040000;
  return {
    name: entry.filename,
    path: joinRemotePath(basePath, entry.filename),
    isDirectory,
    size: entry.attrs.size,
  };
}

export async function listRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteDirectoryEntry[]> {
  const startedAt = Date.now();
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    });

    return entries
      .filter((entry) => entry.filename !== "." && entry.filename !== "..")
      .map((entry) => mapFileEntry(remotePath, entry))
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) {
          return a.isDirectory ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
      });
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

export async function readRemoteTextFile(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteTextFile> {
  const startedAt = Date.now();
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
  try {
    const statStartedAt = Date.now();
    const metadata = await statRemotePath(environment, remotePath, sftp);
    const statElapsedMs = Date.now() - statStartedAt;
    const readStartedAt = Date.now();
    const content = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath, { encoding: "utf8" });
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
    });

    return {
      path: remotePath,
      content,
      metadata,
    };
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

async function statRemotePath(
  environment: EnvironmentRecord,
  remotePath: string,
  existingSftp?: SFTPWrapper,
): Promise<RemoteFileMetadata> {
  const scoped = existingSftp ? null : await connectSftp(environment);
  const sftp = existingSftp ?? scoped?.sftp;
  const conn = scoped?.conn ?? null;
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
    conn?.end();
  }
}

export async function getRemoteFileMetadata(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteFileMetadata> {
  return statRemotePath(environment, remotePath);
}

export async function writeRemoteTextFile(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
): Promise<RemoteFileWriteResult> {
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

// 添加文件删除功能
export async function deleteRemoteFile(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    });
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

// 添加目录删除功能
export async function deleteRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    });
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

// 添加创建目录功能
export async function createRemoteDirectory(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    });
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

// 添加检查路径是否存在
export async function remotePathExists(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<boolean> {
  const cacheKey = environmentCacheKey(environment);
  const { conn, sftp } = await connectSftp(environment);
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
    return exists;
  } finally {
    const session = await sftpSessionCache.get(cacheKey);
    if (session?.conn === conn) {
      scheduleSessionDisposal(cacheKey, session);
    } else {
      conn.end();
    }
  }
}

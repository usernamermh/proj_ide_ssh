import { Client, FileEntry, SFTPWrapper } from "ssh2";
import { EnvironmentRecord, RemoteFileMetadata, RemoteFileWriteResult, RemoteTextFile } from "./types";

export interface RemoteDirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
}

function connectSftp(environment: EnvironmentRecord, timeoutMs = 8000): Promise<{
  conn: Client;
  sftp: SFTPWrapper;
}> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn
      .on("ready", () => {
        conn.sftp((error, sftp) => {
          if (error || !sftp) {
            conn.end();
            reject(error ?? new Error("failed to initialize sftp"));
            return;
          }
          resolve({ conn, sftp });
        });
      })
      .on("error", (error: Error) => {
        reject(error);
      })
      .connect({
        host: environment.hostName,
        port: environment.port,
        username: environment.user,
        password: environment.importedPassword || undefined,
        readyTimeout: timeoutMs,
        tryKeyboard: Boolean(environment.importedPassword),
        keepaliveInterval: 1000,
      });
  });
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
  const { conn, sftp } = await connectSftp(environment);
  try {
    const entries = await new Promise<FileEntry[]>((resolve, reject) => {
      sftp.readdir(remotePath, (error, list) => {
        if (error || !list) {
          reject(error ?? new Error(`failed to read directory: ${remotePath}`));
          return;
        }
        resolve(list);
      });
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
    conn.end();
  }
}

export async function readRemoteTextFile(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteTextFile> {
  const { conn, sftp } = await connectSftp(environment);
  try {
    const metadata = await statRemotePath(environment, remotePath, sftp);
    const content = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = sftp.createReadStream(remotePath, { encoding: "utf8" });
      stream.on("data", (chunk: Buffer | string) => {
        chunks.push(Buffer.from(chunk));
      });
      stream.on("error", (error: Error) => reject(error));
      stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

    return {
      path: remotePath,
      content,
      metadata,
    };
  } finally {
    conn.end();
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
    conn.end();
  }
}

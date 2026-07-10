export type AuthMode = "auto" | "password" | "ssh-key" | "agent";

export interface ImportedSshProfile {
  sourceConfigPath: string;
  hostAlias: string;
  hostName: string;
  user?: string;
  port?: number;
  proxyJump?: string;
  identityFile?: string;
  startDir?: string;
  importedPassword?: string;
  importedAt: string;
}

export interface EnvironmentRecord {
  id: string;
  label: string;
  source: "imported" | "manual";
  sourceConfigPath?: string;
  hostAlias: string;
  hostName: string;
  user: string;
  port: number;
  proxyJump?: string;
  authMode: AuthMode;
  defaultWorkspacePath?: string;
  preferredPythonPath?: string;
  credentialRef?: string;
  importedPassword?: string;
  hasSecret?: boolean;
  importedAt?: string;
  lastUsedAt?: string;
}

export interface EnvironmentCursorPosition {
  line: number;
  column: number;
}

export interface EnvironmentSessionState {
  currentPath?: string | null;
  openTabs: string[];
  currentFilePath?: string | null;
  cursorPositions: Record<string, EnvironmentCursorPosition>;
}

export interface TcpProbeResult {
  ok: boolean;
  message: string;
}

export interface SshProbeResult {
  ok: boolean;
  message: string;
  pwd?: string;
  stderr?: string;
}

export interface EnvironmentProbeResult {
  hostAlias: string;
  hostName: string;
  port: number;
  user: string;
  startDir?: string;
  proxyJump?: string;
  tcp: TcpProbeResult;
  ssh?: SshProbeResult;
}

export interface RemoteFileWriteResult {
  path: string;
  bytesWritten: number;
  modifiedTimeMs?: number;
}

export interface RemoteFileMetadata {
  size: number;
  modifiedTimeMs?: number;
}

export interface RemoteTextFile {
  path: string;
  content: string;
  metadata: RemoteFileMetadata;
  preview?: {
    offset: number;
    bytesRead: number;
    nextOffset: number;
    truncated: boolean;
  };
}

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspDiagnostic {
  message: string;
  severity?: number;
  range: LspRange;
  source?: string;
  code?: number | string;
}

export interface LspCompletionItem {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string;
  insertText?: string;
  sortText?: string;
}

export interface LspHoverResult {
  contents: string;
  range?: LspRange;
}

// API Response types
export interface ApiResponse<T = unknown> {
  ok: boolean;
  message?: string;
  data?: T;
}

export interface EnvironmentListResponse {
  environments: EnvironmentRecord[];
}

export interface EnvironmentSessionResponse {
  session: EnvironmentSessionState | null;
}

export interface EnvironmentProbeResponse {
  environmentId: string;
  probe: EnvironmentProbeResult;
}

export interface FileListResponse {
  entries: Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    childEntryCount?: number | null;
    detailsLoaded?: boolean;
  }>;
  childDirCountsComplete?: boolean;
}

export interface FileContentResponse {
  path: string;
  content: string;
  metadata: RemoteFileMetadata;
}

export interface FileWriteResponse {
  path: string;
  bytesWritten: number;
  modifiedTimeMs?: number;
}

export interface LspStatusResponse {
  connected: boolean;
  initialized: boolean;
  serverCommand: string;
  workspacePath: string;
  lastError: string;
  openDocuments: string[];
}

export interface TerminalExecResponse {
  output: string;
  cwd: string;
  exitCode: number;
  mutates: boolean;
  refreshDirectories: string[];
}

export interface ExecResponse {
  output: string;
}

// Error types
export class ApiError extends Error {
  constructor(
    message: string,
    public statusCode: number = 500,
    public code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

// Cache configuration
export interface CacheConfig {
  ttlMs: number;
  maxSize: number;
}

export const DEFAULT_CACHE_CONFIG: CacheConfig = {
  ttlMs: 5000,
  maxSize: 256,
};

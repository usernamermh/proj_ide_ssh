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

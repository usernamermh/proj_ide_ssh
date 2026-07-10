import { ClientChannel } from "ssh2";
import {
  EnvironmentRecord,
  LspCompletionItem,
  LspDiagnostic,
  LspHoverResult,
  LspLocation,
  LspPosition,
  RemoteFileMetadata,
  RemoteTextFile,
  RemoteFileWriteResult,
} from "./types";
import { acquireSshLease, releaseSshLease, SshLease, trimLogText } from "./sshSessionPool";
import { perfLog } from "./perfLog";
import type { ListRemoteDirectoryOptions, RemoteDirectoryEntry } from "./remoteFs";

interface RemoteAgentSession {
  environment: EnvironmentRecord;
  lease: SshLease;
  stream: ClientChannel;
  cacheKey: string;
  agentSessionId: string;
  protocolVersion: string;
  recvBuffer: string;
  nextId: number;
  pending: Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
      startedAt: number;
      method: string;
    }
  >;
  createdAt: number;
  lastUsedAt: number;
  lastHealthAt: number;
}

interface RemoteAgentRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface RemoteAgentRequestContext {
  remotePath?: string;
  workspacePath?: string;
  terminalId?: string;
  watchId?: string;
  outputCursor?: number;
  completedCursor?: number;
  itemCount?: number;
}

interface RemoteAgentResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

interface RemoteAgentListDirResult {
  entries: RemoteDirectoryEntry[];
  childDirCountsComplete: boolean;
}

interface RemoteAgentStatResult {
  path: string;
  metadata: RemoteFileMetadata;
}

interface RemoteAgentExistsResult {
  path: string;
  exists: boolean;
}

interface RemoteAgentPathMutationResult {
  path: string;
  ok: boolean;
}

interface RemoteAgentWatchEvent {
  watchId: string;
  path: string;
  changed: boolean;
  kind: "directory";
  signature: string;
  checkedAtMs: number;
}

interface RemoteAgentBusEvent {
  id: number;
  type: string;
  atMs: number;
  watchId?: string;
  terminalId?: string;
  output?: string;
  outputCursor?: number;
  completedCursor?: number;
  completed?: Array<{
    token: string;
    exitCode: number;
    cwd: string;
    completedAtMs: number;
  }>;
  closed?: boolean;
  exitCode?: number | null;
  cwd?: string;
  state?: "ready" | "closed";
  lastError?: string;
  workspacePath?: string;
  path?: string;
  kind?: "directory";
  changed?: boolean;
  signature?: string;
  checkedAtMs?: number;
  status?: RemoteAgentLspStatus;
  diagnostics?: LspDiagnostic[];
  health?: RemoteAgentHealthResult;
  stats?: RemoteAgentStatsResult;
  message?: string;
}

export interface RemoteAgentLspStatus {
  connected: boolean;
  initialized: boolean;
  serverCommand: string;
  workspacePath: string;
  lastError: string;
  openDocuments: string[];
}

interface RemoteAgentTerminalCompletion {
  token: string;
  exitCode: number;
  cwd: string;
  completedAtMs: number;
}

export interface RemoteAgentTerminalExecResult {
  output: string;
  cwd: string;
  exitCode: number;
  sessionId: string;
  created: boolean;
  historySize: number;
  token: string;
}

export interface RemoteAgentTerminalCreateResult {
  sessionId: string;
  cwd: string;
  created: boolean;
  historySize: number;
  outputCursor: number;
  completedCursor: number;
  state: "ready" | "closed";
  lastError: string;
}

export interface RemoteAgentTerminalInputResult {
  sessionId: string;
  token: string;
  accepted: boolean;
  pendingCommandCount: number;
}

export interface RemoteAgentTerminalReadResult {
  sessionId: string;
  output: string;
  outputCursor: number;
  completedCursor: number;
  completed: RemoteAgentTerminalCompletion[];
  closed: boolean;
  exitCode?: number | null;
  cwd: string;
  state: "ready" | "closed";
  lastError: string;
}

export interface RemoteAgentTerminalSubscribeResult {
  terminalId: string;
  cursor: number;
  outputCursor: number;
  completedCursor: number;
  output: string;
  completed: RemoteAgentTerminalCompletion[];
  closed: boolean;
  exitCode?: number | null;
  cwd: string;
  state: "ready" | "closed";
  lastError: string;
}

export interface RemoteAgentLspOpenResult {
  status: RemoteAgentLspStatus;
  diagnostics: LspDiagnostic[];
}

export interface RemoteAgentLspSaveResult {
  status: RemoteAgentLspStatus;
  diagnostics: LspDiagnostic[];
}

export interface RemoteAgentLspDefinitionResult {
  status: RemoteAgentLspStatus;
  locations: LspLocation[];
}

export interface RemoteAgentLspCompletionResult {
  status: RemoteAgentLspStatus;
  items: LspCompletionItem[];
}

export interface RemoteAgentLspHoverResult {
  status: RemoteAgentLspStatus;
  hover: LspHoverResult | null;
}

export interface RemoteAgentHealthResult {
  ok: boolean;
  status: "online" | "degraded";
  protocolVersion: string;
  agentSessionId: string;
  logLevel: "error" | "warn" | "info" | "debug";
  nowMs: number;
  startedAtMs: number;
  uptimeMs: number;
  terminalSessionCount: number;
  lspSessionCount: number;
  watchSessionCount: number;
  recentErrors: string[];
}

interface RemoteAgentHelloResult {
  ok: true;
  protocolVersion: string;
  agentSessionId: string;
  logLevel: "error" | "warn" | "info" | "debug";
  startedAtMs: number;
  capabilities: {
    files: boolean;
    terminal: boolean;
    lsp: boolean;
    events: boolean;
    watch: boolean;
  };
}

export interface RemoteAgentStatsResult extends RemoteAgentHealthResult {
  terminalSessions: Array<{
    terminalId: string;
    cwd: string;
    pendingCommandCount: number;
    completedCommandCount: number;
    closed: boolean;
    outputCursor: number;
    completedCursor: number;
    lastUsedAtMs: number;
  }>;
  lspSessions: Array<{
    workspacePath: string;
    connected: boolean;
    initialized: boolean;
    openDocumentCount: number;
    diagnosticFileCount: number;
    lastError: string;
  }>;
}

export interface RemoteAgentLogLevelResult {
  level: "error" | "warn" | "info" | "debug";
  levels: Array<"error" | "warn" | "info" | "debug">;
}

const REMOTE_AGENT_IDLE_TIMEOUT_MS = Number.parseInt(
  process.env.REMOTE_IDE_REMOTE_AGENT_IDLE_TIMEOUT_MS ?? "300000",
  10,
);
const REMOTE_AGENT_PROTOCOL_VERSION = "0.2.0";
const REMOTE_AGENT_FILES_ENABLED = (process.env.REMOTE_IDE_USE_AGENT_FILES ?? "1") !== "0";
const REMOTE_AGENT_TERMINAL_ENABLED = (process.env.REMOTE_IDE_USE_AGENT_TERMINAL ?? "1") !== "0";
const REMOTE_AGENT_LSP_ENABLED = (process.env.REMOTE_IDE_USE_AGENT_LSP ?? "1") !== "0";
const REMOTE_AGENT_COMMAND = [
  "import base64",
  "import fcntl",
  "import json",
  "import os",
  "import pty",
  "import select",
  "import shlex",
  "import subprocess",
  "import struct",
  "import sys",
  "import termios",
  "import threading",
  "import time",
  "import uuid",
  "",
  "AGENT_STARTED_AT_MS = int(time.time() * 1000)",
  "AGENT_SESSION_ID = uuid.uuid4().hex",
  `AGENT_PROTOCOL_VERSION = '${REMOTE_AGENT_PROTOCOL_VERSION}'`,
  "LSP_SESSIONS = {}",
  "TERMINAL_SESSIONS = {}",
  "WATCH_SESSIONS = {}",
  "AGENT_EVENTS = []",
  "AGENT_EVENT_BASE = 0",
  "AGENT_EVENT_LIMIT = 1000",
  "TERMINAL_OUTPUT_LIMIT = 1024 * 1024",
  "CWD_MARKER = '__CODEX_CWD__'",
  "EXIT_MARKER = '__CODEX_EXIT__'",
  "MARKER_PREFIXES = (CWD_MARKER + ':', EXIT_MARKER + ':')",
  "AGENT_RECENT_ERRORS = []",
  "AGENT_LOG_LEVEL = 'info'",
  "AGENT_LOG_LEVELS = ('error', 'warn', 'info', 'debug')",
  "",
  "def _now_ms():",
  "    return int(time.time() * 1000)",
  "",
  "def _record_agent_warn(message):",
  "    if not message:",
  "        return",
  "    _push_agent_event('agent.warn', {'message': str(message)})",
  "",
  "def _record_agent_error(message):",
  "    if not message:",
  "        return",
  "    AGENT_RECENT_ERRORS.append(str(message))",
  "    if len(AGENT_RECENT_ERRORS) > 20:",
  "        del AGENT_RECENT_ERRORS[:-20]",
  "    _push_agent_event('agent.error', {'message': str(message)})",
  "    _push_agent_status_event(str(message))",
  "",
  "def hello(_payload):",
  "    return {",
  "        'ok': True,",
  "        'protocolVersion': AGENT_PROTOCOL_VERSION,",
  "        'agentSessionId': AGENT_SESSION_ID,",
  "        'logLevel': AGENT_LOG_LEVEL,",
  "        'startedAtMs': AGENT_STARTED_AT_MS,",
  "        'capabilities': {",
  "            'files': True,",
  "            'terminal': True,",
  "            'lsp': True,",
  "            'events': True,",
  "            'watch': True,",
  "        },",
  "    }",
  "",
  "def _push_agent_event(event_type, payload=None):",
  "    global AGENT_EVENT_BASE",
  "    event = {'id': AGENT_EVENT_BASE + len(AGENT_EVENTS), 'type': event_type, 'atMs': _now_ms()}",
  "    if payload:",
  "        event.update(payload)",
  "    AGENT_EVENTS.append(event)",
  "    if len(AGENT_EVENTS) > AGENT_EVENT_LIMIT:",
  "        trim = len(AGENT_EVENTS) - AGENT_EVENT_LIMIT",
  "        del AGENT_EVENTS[:trim]",
  "        AGENT_EVENT_BASE += trim",
  "    return event",
  "",
  "def _agent_event_cursor():",
  "    return AGENT_EVENT_BASE + len(AGENT_EVENTS)",
  "",
  "def _health_payload():",
  "    now_ms = _now_ms()",
  "    degraded = any((not session.get('connected')) or bool(session.get('lastError')) for session in LSP_SESSIONS.values())",
  "    return {",
  "        'ok': True,",
  "        'status': 'degraded' if degraded else 'online',",
  "        'protocolVersion': AGENT_PROTOCOL_VERSION,",
  "        'agentSessionId': AGENT_SESSION_ID,",
  "        'logLevel': AGENT_LOG_LEVEL,",
  "        'nowMs': now_ms,",
  "        'startedAtMs': AGENT_STARTED_AT_MS,",
  "        'uptimeMs': max(0, now_ms - AGENT_STARTED_AT_MS),",
  "        'terminalSessionCount': len(TERMINAL_SESSIONS),",
  "        'lspSessionCount': len(LSP_SESSIONS),",
  "        'watchSessionCount': len(WATCH_SESSIONS),",
  "        'recentErrors': AGENT_RECENT_ERRORS[-10:],",
  "    }",
  "",
  "def _stats_payload():",
  "    base = _health_payload()",
  "    terminal_sessions = []",
  "    for terminal_id, session in TERMINAL_SESSIONS.items():",
  "        terminal_sessions.append({",
  "            'terminalId': terminal_id,",
  "            'cwd': session.get('cwd') or '',",
  "            'pendingCommandCount': len(session.get('pendingCommands') or {}),",
  "            'completedCommandCount': len(session.get('completedCommands') or []),",
  "            'closed': bool(session.get('closed')),",
  "            'outputCursor': int(session.get('outputBase', 0)) + len(session.get('visibleOutput', '')),",
  "            'completedCursor': int(session.get('completedBase', 0)) + len(session.get('completedCommands') or []),",
  "            'lastUsedAtMs': int(session.get('lastUsedAtMs') or 0),",
  "        })",
  "    lsp_sessions = []",
  "    for workspace_path, session in LSP_SESSIONS.items():",
  "        lsp_sessions.append({",
  "            'workspacePath': workspace_path,",
  "            'connected': bool(session.get('connected')),",
  "            'initialized': bool(session.get('initialized')),",
  "            'openDocumentCount': len([uri for uri, doc in (session.get('documents') or {}).items() if doc.get('isOpen')]),",
  "            'diagnosticFileCount': len(session.get('diagnostics') or {}),",
  "            'lastError': session.get('lastError') or '',",
  "        })",
  "    base['terminalSessions'] = terminal_sessions",
  "    base['lspSessions'] = lsp_sessions",
  "    return base",
  "",
  "def _push_agent_status_event(message=''):",
  "    payload = {",
  "        'health': _health_payload(),",
  "        'stats': _stats_payload(),",
  "    }",
  "    if message:",
  "        payload['message'] = str(message)",
  "    _push_agent_event('agent.status', payload)",
  "",
  "def log_level(payload):",
  "    global AGENT_LOG_LEVEL",
  "    requested = str(payload.get('level') or '').strip().lower()",
  "    if requested:",
  "        if requested not in AGENT_LOG_LEVELS:",
  "            raise RuntimeError(f'invalid log level: {requested}')",
  "        AGENT_LOG_LEVEL = requested",
  "        _push_agent_status_event(f'log level set to {requested}')",
  "    return {'level': AGENT_LOG_LEVEL, 'levels': list(AGENT_LOG_LEVELS)}",
  "",
  "def _resolve_cwd(value):",
  "    path = os.path.abspath(os.path.expanduser(value or '~'))",
  "    if os.path.isdir(path):",
  "        return path",
  "    return os.path.abspath(os.path.expanduser('~'))",
  "",
  "def _remote_path_to_uri(path):",
  "    return 'file://' + path",
  "",
  "def _build_directory_signature(path):",
  "    parts = []",
  "    with os.scandir(path) as iterator:",
  "        for entry in iterator:",
  "            if entry.name in ('.', '..'):",
  "                continue",
  "            try:",
  "                stat_result = entry.stat(follow_symlinks=False)",
  "                mode = 'd' if entry.is_dir(follow_symlinks=False) else 'f'",
  "                parts.append(f\"{entry.name}|{mode}|{int(stat_result.st_mtime_ns)}|{int(stat_result.st_size)}\")",
  "            except OSError:",
  "                parts.append(f\"{entry.name}|e\")",
  "    parts.sort()",
  "    return '\\n'.join(parts)",
  "",
  "def _watch_session_event(session, changed, signature, checked_at_ms):",
  "    return {",
  "        'watchId': session['watchId'],",
  "        'path': session['path'],",
  "        'changed': bool(changed),",
  "        'kind': 'directory',",
  "        'signature': signature,",
  "        'checkedAtMs': checked_at_ms,",
  "    }",
  "",
  "def _poll_watch_sessions(watch_ids=None):",
  "    selected_ids = None",
  "    if watch_ids:",
  "        selected_ids = {str(item) for item in watch_ids if str(item)}",
  "    events = []",
  "    for watch_id, session in list(WATCH_SESSIONS.items()):",
  "        if selected_ids is not None and watch_id not in selected_ids:",
  "            continue",
  "        path = session['path']",
  "        checked_at_ms = _now_ms()",
  "        try:",
  "            signature = _build_directory_signature(path)",
  "        except Exception as error:",
  "            _record_agent_warn(f'watch signature refresh failed path={path}: {error}')",
  "            signature = f'error:{error}'",
  "        changed = signature != session.get('lastSignature')",
  "        if changed:",
  "            session['lastSignature'] = signature",
  "        session['lastCheckedAtMs'] = checked_at_ms",
  "        event = _watch_session_event(session, changed, signature, checked_at_ms)",
  "        events.append(event)",
  "        if changed:",
  "            _push_agent_event('fs.watch', event)",
  "    return events",
  "",
  "def _notify_watch_sessions_for_path(path):",
  "    normalized_path = os.path.abspath(os.path.expanduser(path or '.'))",
  "    affected_paths = set()",
  "    cursor = normalized_path",
  "    while cursor:",
  "        affected_paths.add(cursor)",
  "        parent = os.path.dirname(cursor)",
  "        if parent == cursor:",
  "            break",
  "        cursor = parent",
  "    for watch_id, session in list(WATCH_SESSIONS.items()):",
  "        watch_path = session.get('path') or ''",
  "        if watch_path not in affected_paths:",
  "            continue",
  "        checked_at_ms = _now_ms()",
  "        try:",
  "            signature = _build_directory_signature(watch_path)",
  "        except Exception as error:",
  "            _record_agent_warn(f'watch notify refresh failed path={watch_path}: {error}')",
  "            signature = f'error:{error}'",
  "        changed = signature != session.get('lastSignature')",
  "        session['lastSignature'] = signature",
  "        session['lastCheckedAtMs'] = checked_at_ms",
  "        if changed:",
  "            _push_agent_event('fs.watch', _watch_session_event(session, True, signature, checked_at_ms))",
  "",
  "def _format_lsp_message(payload):",
  "    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')",
  "    header = f'Content-Length: {len(body)}\\r\\n\\r\\n'.encode('ascii')",
  "    return header + body",
  "",
  "def _lsp_status_payload(session):",
  "    return {",
  "        'connected': bool(session['connected']),",
  "        'initialized': bool(session['initialized']),",
  "        'serverCommand': session['serverCommand'],",
  "        'workspacePath': session['workspacePath'],",
  "        'lastError': session['lastError'],",
  "        'openDocuments': sorted([uri for uri, doc in session['documents'].items() if doc.get('isOpen')]),",
  "    }",
  "",
  "def _lsp_diagnostics_for_path(session, remote_path):",
  "    return session['diagnostics'].get(_remote_path_to_uri(remote_path), [])",
  "",
  "def _lsp_respond(session, request_id, result):",
  "    payload = {'jsonrpc': '2.0', 'id': request_id, 'result': result}",
  "    session['process'].stdin.write(_format_lsp_message(payload))",
  "    session['process'].stdin.flush()",
  "",
  "def _lsp_handle_server_request(session, payload):",
  "    method = payload.get('method')",
  "    if method == 'workspace/configuration':",
  "        items = (payload.get('params') or {}).get('items') or []",
  "        result = []",
  "        for item in items:",
  "            section = item.get('section')",
  "            if section == 'python':",
  "                result.append({'pythonPath': session['pythonPath']})",
  "            elif section == 'python.analysis':",
  "                result.append({",
  "                    'diagnosticMode': 'openFilesOnly',",
  "                    'typeCheckingMode': 'basic',",
  "                    'autoSearchPaths': True,",
  "                    'useLibraryCodeForTypes': True,",
  "                    'indexing': False,",
  "                })",
  "            else:",
  "                result.append({})",
  "        _lsp_respond(session, payload['id'], result)",
  "        return",
  "    _lsp_respond(session, payload['id'], None)",
  "",
  "def _lsp_handle_payload(session, payload):",
  "    if 'method' in payload and 'id' in payload:",
  "        _lsp_handle_server_request(session, payload)",
  "        return",
  "    if payload.get('method') == 'textDocument/publishDiagnostics':",
  "        params = payload.get('params') or {}",
  "        uri = params.get('uri') or ''",
  "        session['diagnostics'][uri] = params.get('diagnostics') or []",
  "        _push_agent_event('lsp.diagnostics', {",
  "            'workspacePath': session['workspacePath'],",
  "            'path': uri.replace('file://', ''),",
  "            'status': _lsp_status_payload(session),",
  "            'diagnostics': session['diagnostics'][uri],",
  "        })",
  "        return",
  "    if payload.get('method') == 'window/logMessage':",
  "        params = payload.get('params') or {}",
  "        message = params.get('message') or ''",
  "        if message:",
  "            session['lastError'] = str(message)",
  "            _push_agent_event('lsp.status', {",
  "                'workspacePath': session['workspacePath'],",
  "                'status': _lsp_status_payload(session),",
  "                'message': session['lastError'],",
  "            })",
  "            _push_agent_status_event(session['lastError'])",
  "        return",
  "    if 'id' not in payload:",
  "        return",
  "    entry = session['pending'].pop(payload['id'], None)",
  "    if entry is None:",
  "        return",
  "    if payload.get('error'):",
  "        entry['error'] = payload['error'].get('message') or 'LSP request failed'",
  "    else:",
  "        entry['result'] = payload.get('result')",
  "    entry['event'].set()",
  "",
  "def _lsp_drain_messages(session):",
  "    buffer = session['recvBuffer']",
  "    while True:",
  "        header_end = buffer.find(b'\\r\\n\\r\\n')",
  "        if header_end == -1:",
  "            break",
  "        header = buffer[:header_end].decode('utf-8', errors='replace')",
  "        match = None",
  "        for line in header.split('\\r\\n'):",
  "            if line.lower().startswith('content-length:'):",
  "                match = int(line.split(':', 1)[1].strip())",
  "                break",
  "        if match is None:",
  "            buffer = buffer[header_end + 4:]",
  "            continue",
  "        total = header_end + 4 + match",
  "        if len(buffer) < total:",
  "            break",
  "        body = buffer[header_end + 4:total].decode('utf-8', errors='replace')",
  "        buffer = buffer[total:]",
  "        try:",
  "            payload = json.loads(body)",
  "        except Exception:",
  "            continue",
  "        _lsp_handle_payload(session, payload)",
  "    session['recvBuffer'] = buffer",
  "",
  "def _lsp_reader_loop(workspace_path):",
  "    while True:",
  "        session = LSP_SESSIONS.get(workspace_path)",
  "        if session is None:",
  "            return",
  "        process = session['process']",
  "        chunk = process.stdout.read(4096)",
  "        if not chunk:",
  "            with session['lock']:",
  "                session['connected'] = False",
  "                session['initialized'] = False",
  "                session['lastError'] = session['stderrTail'] or f'remote LSP process exited code={process.poll()}'",
  "                _record_agent_error(session['lastError'])",
  "                _push_agent_event('lsp.exit', {",
  "                    'workspacePath': session['workspacePath'],",
  "                    'status': _lsp_status_payload(session),",
  "                    'message': session['lastError'],",
  "                })",
  "                _push_agent_status_event(session['lastError'])",
  "                for entry in session['pending'].values():",
  "                    entry['error'] = 'remote LSP stream closed'",
  "                    entry['event'].set()",
  "                session['pending'].clear()",
  "            return",
  "        with session['lock']:",
  "            session['stdoutTail'] = (session['stdoutTail'] + chunk.decode('utf-8', errors='replace'))[-4000:]",
  "            session['recvBuffer'] += chunk",
  "            _lsp_drain_messages(session)",
  "",
  "def _lsp_stderr_loop(workspace_path):",
  "    while True:",
  "        session = LSP_SESSIONS.get(workspace_path)",
  "        if session is None:",
  "            return",
  "        chunk = session['process'].stderr.read(4096)",
  "        if not chunk:",
  "            return",
  "        message = chunk.decode('utf-8', errors='replace')",
  "        with session['lock']:",
  "            session['stderrTail'] = (session['stderrTail'] + message)[-4000:]",
  "            session['lastError'] = message.strip() or session['lastError']",
  "            if session['lastError']:",
  "                _record_agent_error(session['lastError'])",
  "                _push_agent_event('lsp.status', {",
  "                    'workspacePath': session['workspacePath'],",
  "                    'status': _lsp_status_payload(session),",
  "                    'message': session['lastError'],",
  "                })",
  "                _push_agent_status_event(session['lastError'])",
  "",
  "def _lsp_request(session, method, params):",
  "    with session['lock']:",
  "        if not session['connected']:",
  "            raise RuntimeError('remote LSP stream is not available')",
  "        request_id = session['nextId']",
  "        session['nextId'] += 1",
  "        entry = {'event': threading.Event(), 'result': None, 'error': None}",
  "        session['pending'][request_id] = entry",
  "        payload = {'jsonrpc': '2.0', 'id': request_id, 'method': method, 'params': params}",
  "        session['process'].stdin.write(_format_lsp_message(payload))",
  "        session['process'].stdin.flush()",
  "    if not entry['event'].wait(15):",
  "        with session['lock']:",
  "            session['pending'].pop(request_id, None)",
  "        raise RuntimeError(f'LSP {method} timed out')",
  "    if entry['error']:",
  "        raise RuntimeError(str(entry['error']))",
  "    return entry['result']",
  "",
  "def _lsp_notify(session, method, params):",
  "    with session['lock']:",
  "        if not session['connected']:",
  "            raise RuntimeError('remote LSP stream is not available')",
  "        payload = {'jsonrpc': '2.0', 'method': method, 'params': params}",
  "        session['process'].stdin.write(_format_lsp_message(payload))",
  "        session['process'].stdin.flush()",
  "",
  "def ensure_lsp(payload):",
  "    workspace_path = payload.get('workspacePath') or ''",
  "    if not workspace_path:",
  "        raise RuntimeError('workspacePath is required')",
  "    python_path = payload.get('pythonPath') or 'python3'",
  "    host_alias = payload.get('hostAlias') or 'workspace'",
  "    session = LSP_SESSIONS.get(workspace_path)",
  "    if session is None or session['process'].poll() is not None or not session.get('connected', False):",
  "        previous_documents = dict((session or {}).get('documents') or {})",
  "        previous_diagnostics = dict((session or {}).get('diagnostics') or {})",
  "        previous_error = (session or {}).get('lastError') or ''",
  "        previous_process = (session or {}).get('process')",
  "        if previous_process is not None and previous_process.poll() is None:",
  "            try:",
  "                previous_process.terminate()",
  "            except OSError:",
  "                pass",
  "        process = subprocess.Popen(",
  "            ['pyright-langserver', '--stdio'],",
  "            cwd=workspace_path,",
  "            stdin=subprocess.PIPE,",
  "            stdout=subprocess.PIPE,",
  "            stderr=subprocess.PIPE,",
  "            bufsize=0,",
  "        )",
  "        session = {",
  "            'workspacePath': workspace_path,",
  "            'pythonPath': python_path,",
  "            'hostAlias': host_alias,",
  "            'process': process,",
  "            'lock': threading.Lock(),",
  "            'nextId': 1,",
  "            'pending': {},",
  "            'recvBuffer': b'',",
  "            'diagnostics': previous_diagnostics,",
  "            'documents': previous_documents,",
  "            'connected': True,",
  "            'initialized': False,",
  "            'serverCommand': f\"cd {workspace_path} && pyright-langserver --stdio\",",
  "            'lastError': previous_error,",
  "            'stdoutTail': '',",
  "            'stderrTail': '',",
  "        }",
  "        LSP_SESSIONS[workspace_path] = session",
  "        threading.Thread(target=_lsp_reader_loop, args=(workspace_path,), daemon=True).start()",
  "        threading.Thread(target=_lsp_stderr_loop, args=(workspace_path,), daemon=True).start()",
  "    if not session['initialized']:",
  "        root_uri = _remote_path_to_uri(workspace_path)",
  "        _lsp_request(session, 'initialize', {",
  "            'processId': None,",
  "            'rootUri': root_uri,",
  "            'rootPath': workspace_path,",
  "            'workspaceFolders': [{'uri': root_uri, 'name': host_alias}],",
  "            'capabilities': {",
  "                'workspace': {'configuration': True},",
  "                'textDocument': {",
  "                    'synchronization': {'didSave': True, 'dynamicRegistration': False, 'willSave': False},",
  "                    'completion': {'completionItem': {'documentationFormat': ['plaintext', 'markdown'], 'snippetSupport': False}},",
  "                    'hover': {'contentFormat': ['markdown', 'plaintext']},",
  "                },",
  "            },",
  "            'clientInfo': {'name': 'proj-ide-ssh-remote-agent', 'version': '0.1.0'},",
  "        })",
  "        _lsp_notify(session, 'initialized', {})",
  "        session['initialized'] = True",
  "        session['lastError'] = ''",
  "        _push_agent_event('lsp.status', {",
  "            'workspacePath': session['workspacePath'],",
  "            'status': _lsp_status_payload(session),",
  "        })",
  "        _push_agent_status_event('lsp initialized')",
  "        for uri, document in list(session['documents'].items()):",
  "            if document.get('isOpen'):",
  "                _lsp_notify(session, 'textDocument/didOpen', {",
  "                    'textDocument': {",
  "                        'uri': uri,",
  "                        'languageId': document.get('languageId') or 'python',",
  "                        'version': document.get('version') or 1,",
  "                        'text': document.get('text') or '',",
  "                    },",
  "                })",
  "    return {'status': _lsp_status_payload(session)}",
  "",
  "def lsp_status(payload):",
  "    workspace_path = payload.get('workspacePath') or ''",
  "    session = LSP_SESSIONS.get(workspace_path)",
  "    if session is None:",
  "        return {",
  "            'status': {",
  "                'connected': False,",
  "                'initialized': False,",
  "                'serverCommand': 'pyright-langserver --stdio',",
  "                'workspacePath': workspace_path,",
  "                'lastError': '',",
  "                'openDocuments': [],",
  "            }",
  "        }",
  "    return {'status': _lsp_status_payload(session)}",
  "",
  "def lsp_open(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    content = payload.get('content') or ''",
  "    language_id = payload.get('languageId') or 'python'",
  "    session = LSP_SESSIONS[workspace_path]",
  "    uri = _remote_path_to_uri(remote_path)",
  "    existing = session['documents'].get(uri)",
  "    if existing is not None:",
  "        if existing.get('text') != content:",
  "            return lsp_change(payload)",
  "        return {",
  "            'status': _lsp_status_payload(session),",
  "            'diagnostics': _lsp_diagnostics_for_path(session, remote_path),",
  "        }",
  "    session['documents'][uri] = {'version': 1, 'text': content, 'languageId': language_id, 'isOpen': True}",
  "    _lsp_notify(session, 'textDocument/didOpen', {",
  "        'textDocument': {'uri': uri, 'languageId': language_id, 'version': 1, 'text': content}",
  "    })",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'diagnostics': _lsp_diagnostics_for_path(session, remote_path),",
  "    }",
  "",
  "def lsp_change(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    content = payload.get('content') or ''",
  "    language_id = payload.get('languageId') or 'python'",
  "    session = LSP_SESSIONS[workspace_path]",
  "    uri = _remote_path_to_uri(remote_path)",
  "    existing = session['documents'].get(uri)",
  "    if existing is None:",
  "        session['documents'][uri] = {'version': 1, 'text': content, 'languageId': language_id, 'isOpen': True}",
  "        _lsp_notify(session, 'textDocument/didOpen', {",
  "            'textDocument': {'uri': uri, 'languageId': language_id, 'version': 1, 'text': content}",
  "        })",
  "    else:",
  "        next_version = int(existing.get('version') or 1) + 1",
  "        existing['version'] = next_version",
  "        existing['text'] = content",
  "        existing['isOpen'] = True",
  "        session['documents'][uri] = existing",
  "        _lsp_notify(session, 'textDocument/didChange', {",
  "            'textDocument': {'uri': uri, 'version': next_version},",
  "            'contentChanges': [{'text': content}],",
  "        })",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'diagnostics': _lsp_diagnostics_for_path(session, remote_path),",
  "    }",
  "",
  "def lsp_save(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    session = LSP_SESSIONS[workspace_path]",
  "    uri = _remote_path_to_uri(remote_path)",
  "    existing = session['documents'].get(uri)",
  "    if existing is None:",
  "        raise RuntimeError(f'lsp document not open: {remote_path}')",
  "    _lsp_notify(session, 'textDocument/didSave', {",
  "        'textDocument': {'uri': uri},",
  "    })",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'diagnostics': _lsp_diagnostics_for_path(session, remote_path),",
  "    }",
  "",
  "def lsp_diagnostics(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    session = LSP_SESSIONS[workspace_path]",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'diagnostics': _lsp_diagnostics_for_path(session, remote_path),",
  "    }",
  "",
  "def lsp_hover(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    position = payload.get('position') or {}",
  "    session = LSP_SESSIONS[workspace_path]",
  "    result = _lsp_request(session, 'textDocument/hover', {",
  "        'textDocument': {'uri': _remote_path_to_uri(remote_path)},",
  "        'position': {",
  "            'line': int(position.get('line') or 0),",
  "            'character': int(position.get('character') or 0),",
  "        },",
  "    })",
  "    hover = None",
  "    if result and result.get('contents') is not None:",
  "        contents = result.get('contents')",
  "        if isinstance(contents, str):",
  "            normalized = contents",
  "        elif isinstance(contents, dict):",
  "            normalized = contents.get('value') or contents.get('language') or json.dumps(contents, ensure_ascii=False)",
  "        elif isinstance(contents, list):",
  "            parts = []",
  "            for item in contents:",
  "                if isinstance(item, str):",
  "                    parts.append(item)",
  "                elif isinstance(item, dict):",
  "                    parts.append(item.get('value') or item.get('language') or json.dumps(item, ensure_ascii=False))",
  "                else:",
  "                    parts.append(json.dumps(item, ensure_ascii=False))",
  "            normalized = '\\n\\n'.join([part for part in parts if part])",
  "        else:",
  "            normalized = json.dumps(contents, ensure_ascii=False)",
  "        hover = {'contents': normalized}",
  "        if result.get('range') is not None:",
  "            hover['range'] = result.get('range')",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'hover': hover,",
  "    }",
  "",
  "def lsp_definition(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    position = payload.get('position') or {}",
  "    session = LSP_SESSIONS[workspace_path]",
  "    result = _lsp_request(session, 'textDocument/definition', {",
  "        'textDocument': {'uri': _remote_path_to_uri(remote_path)},",
  "        'position': {",
  "            'line': int(position.get('line') or 0),",
  "            'character': int(position.get('character') or 0),",
  "        },",
  "    })",
  "    if result is None:",
  "        locations = []",
  "    elif isinstance(result, list):",
  "        locations = result",
  "    else:",
  "        locations = [result]",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'locations': locations,",
  "    }",
  "",
  "def lsp_completion(payload):",
  "    ensure_lsp(payload)",
  "    workspace_path = payload['workspacePath']",
  "    remote_path = payload['path']",
  "    position = payload.get('position') or {}",
  "    session = LSP_SESSIONS[workspace_path]",
  "    result = _lsp_request(session, 'textDocument/completion', {",
  "        'textDocument': {'uri': _remote_path_to_uri(remote_path)},",
  "        'position': {",
  "            'line': int(position.get('line') or 0),",
  "            'character': int(position.get('character') or 0),",
  "        },",
  "    })",
  "    if isinstance(result, dict) and isinstance(result.get('items'), list):",
  "        items = result.get('items')",
  "    elif isinstance(result, list):",
  "        items = result",
  "    else:",
  "        items = []",
  "    return {",
  "        'status': _lsp_status_payload(session),",
  "        'items': items,",
  "    }",
  "",
  "def lsp_reset(payload):",
  "    workspace_path = payload.get('workspacePath') or ''",
  "    session = LSP_SESSIONS.pop(workspace_path, None)",
  "    if session is None:",
  "        return {'reset': False}",
  "    try:",
  "        if session['process'].poll() is None:",
  "            session['process'].terminate()",
  "    except OSError:",
  "        pass",
  "    _push_agent_event('lsp.status', {",
  "        'workspacePath': workspace_path,",
  "        'status': {",
  "            'connected': False,",
  "            'initialized': False,",
  "            'serverCommand': session.get('serverCommand') or 'pyright-langserver --stdio',",
  "            'workspacePath': workspace_path,",
  "            'lastError': 'manual reset requested',",
  "            'openDocuments': [],",
  "        },",
  "        'message': 'manual reset requested',",
  "    })",
  "    _push_agent_status_event('manual reset requested')",
  "    return {'reset': True}",
  "",
  "def lsp_disconnect(payload):",
  "    workspace_path = payload.get('workspacePath') or ''",
  "    session = LSP_SESSIONS.get(workspace_path)",
  "    if session is None:",
  "        return {'disconnected': False, 'status': lsp_status(payload)['status']}",
  "    with session['lock']:",
  "        session['connected'] = False",
  "        session['initialized'] = False",
  "        session['lastError'] = 'manual transport drop requested'",
  "        for entry in list(session['pending'].values()):",
  "            entry['error'] = 'manual transport drop requested'",
  "            entry['event'].set()",
  "        session['pending'].clear()",
  "    try:",
  "        if session['process'].poll() is None:",
  "            session['process'].terminate()",
  "    except OSError:",
  "        pass",
  "    payload_status = _lsp_status_payload(session)",
  "    _push_agent_event('lsp.status', {",
  "        'workspacePath': workspace_path,",
  "        'status': payload_status,",
  "        'message': 'manual transport drop requested',",
  "    })",
  "    _push_agent_status_event('manual transport drop requested')",
  "    return {'disconnected': True, 'status': payload_status}",
  "",
  "def _append_visible_output(session, text):",
  "    if not text:",
  "        return",
  "    session['visibleOutput'] += text",
  "    if len(session['visibleOutput']) > TERMINAL_OUTPUT_LIMIT:",
  "        trim = len(session['visibleOutput']) - TERMINAL_OUTPUT_LIMIT",
  "        session['visibleOutput'] = session['visibleOutput'][trim:]",
  "        session['outputBase'] += trim",
  "",
  "def _terminal_delta_payload(session_id, session):",
  "    output_base = int(session.get('outputBase') or 0)",
  "    visible_output = session.get('visibleOutput') or ''",
  "    event_output_cursor = int(session.get('eventOutputCursor') or 0)",
  "    if event_output_cursor < output_base:",
  "        event_output_cursor = output_base",
  "    output_offset = max(0, event_output_cursor - output_base)",
  "    output = visible_output[output_offset:]",
  "    next_output_cursor = output_base + len(visible_output)",
  "    completed_base = int(session.get('completedBase') or 0)",
  "    completed_commands = session.get('completedCommands') or []",
  "    event_completed_cursor = int(session.get('eventCompletedCursor') or 0)",
  "    if event_completed_cursor < completed_base:",
  "        event_completed_cursor = completed_base",
  "    completed_offset = max(0, event_completed_cursor - completed_base)",
  "    completed = completed_commands[completed_offset:]",
  "    next_completed_cursor = completed_base + len(completed_commands)",
  "    session['eventOutputCursor'] = next_output_cursor",
  "    session['eventCompletedCursor'] = next_completed_cursor",
  "    return {",
  "        'terminalId': session_id,",
  "        'output': output,",
  "        'outputCursor': next_output_cursor,",
  "        'completedCursor': next_completed_cursor,",
  "        'completed': completed,",
  "        'closed': bool(session.get('closed')),",
  "        'exitCode': session.get('shellExitCode'),",
  "        'cwd': session.get('cwd') or '',",
  "        'state': 'closed' if session.get('closed') else 'ready',",
  "        'lastError': session.get('lastError') or '',",
  "    }",
  "",
  "def _push_terminal_event(session_id, session, event_type, message=''):",
  "    payload = _terminal_delta_payload(session_id, session)",
  "    if message:",
  "        payload['message'] = message",
  "    _push_agent_event(event_type, payload)",
  "",
  "def _push_terminal_cwd_event(session_id, session):",
  "    _push_agent_event('terminal.cwd', {",
  "        'terminalId': session_id,",
  "        'cwd': session.get('cwd') or '',",
  "        'state': 'closed' if session.get('closed') else 'ready',",
  "        'lastError': session.get('lastError') or '',",
  "    })",
  "",
  "def _terminal_state_payload(session):",
  "    return {",
  "        'state': 'closed' if session.get('closed') else 'ready',",
  "        'lastError': session.get('lastError') or '',",
  "    }",
  "",
  "def _process_terminal_line(session_id, session, line):",
  "    normalized = line.rstrip('\\r')",
  "    if normalized.startswith(CWD_MARKER + ':'):",
  "        _, token, cwd = normalized.split(':', 2)",
  "        entry = session['pendingCommands'].get(token)",
  "        if entry is not None:",
  "            entry['cwd'] = cwd or session['cwd']",
  "        return",
  "    if normalized.startswith(EXIT_MARKER + ':'):",
  "        _, token, exit_code_text = normalized.split(':', 2)",
  "        try:",
  "            exit_code = int(exit_code_text or '1')",
  "        except ValueError:",
  "            exit_code = 1",
  "        entry = session['pendingCommands'].pop(token, None)",
  "        cwd = session['cwd']",
  "        if entry is not None and entry.get('cwd'):",
  "            cwd = entry['cwd']",
  "        previous_cwd = session.get('cwd') or ''",
  "        session['cwd'] = _resolve_cwd(cwd)",
  "        if session['cwd'] != previous_cwd:",
  "            _push_terminal_cwd_event(session_id, session)",
  "        session['completedCommands'].append({",
  "            'token': token,",
  "            'exitCode': exit_code,",
  "            'cwd': session['cwd'],",
  "            'completedAtMs': _now_ms(),",
  "        })",
  "        if len(session['completedCommands']) > 200:",
  "            trim_count = len(session['completedCommands']) - 200",
  "            del session['completedCommands'][:trim_count]",
  "            session['completedBase'] += trim_count",
  "        return",
  "    _append_visible_output(session, line + '\\n')",
  "",
  "def _should_hold_terminal_buffer(line_buffer):",
  "    if not line_buffer:",
  "        return False",
  "    marker_candidates = [CWD_MARKER + ':', EXIT_MARKER + ':']",
  "    for marker in marker_candidates:",
  "        if marker.startswith(line_buffer):",
  "            return True",
  "    return False",
  "",
  "def _consume_terminal_text(session_id, session, text):",
  "    session['lineBuffer'] += text.replace('\\r\\n', '\\n')",
  "    while '\\n' in session['lineBuffer']:",
  "        line, session['lineBuffer'] = session['lineBuffer'].split('\\n', 1)",
  "        _process_terminal_line(session_id, session, line)",
  "    if session['lineBuffer'] and not _should_hold_terminal_buffer(session['lineBuffer']):",
  "        _append_visible_output(session, session['lineBuffer'])",
  "        session['lineBuffer'] = ''",
  "",
  "def _terminal_reader_loop(session_id):",
  "    while True:",
  "        session = TERMINAL_SESSIONS.get(session_id)",
  "        if session is None:",
  "            return",
  "        process = session['process']",
  "        master_fd = session['masterFd']",
  "        if process.poll() is not None and session.get('closed'):",
  "            return",
  "        ready, _, _ = select.select([master_fd], [], [], 0.2)",
  "        if ready:",
  "            try:",
  "                payload = os.read(master_fd, 4096)",
  "            except OSError:",
  "                payload = b''",
  "            if payload:",
  "                with session['lock']:",
  "                    _consume_terminal_text(session_id, session, payload.decode('utf-8', errors='replace'))",
  "                    session['lastUsedAtMs'] = _now_ms()",
  "                    _push_terminal_event(session_id, session, 'terminal.update')",
  "        if process.poll() is not None and not session.get('closed'):",
  "            with session['lock']:",
  "                session['closed'] = True",
  "                session['shellExitCode'] = process.returncode",
  "                session['lastError'] = f'terminal shell exited code={process.returncode}'",
  "                _record_agent_error(session['lastError'])",
  "                if session['lineBuffer'] and not session['lineBuffer'].startswith(MARKER_PREFIXES):",
  "                    _append_visible_output(session, session['lineBuffer'])",
  "                session['lineBuffer'] = ''",
  "                _append_visible_output(session, f'\\n[shell exited {process.returncode}]\\n')",
  "                _push_terminal_event(session_id, session, 'terminal.exit', session['lastError'])",
  "                _push_agent_status_event(session['lastError'])",
  "            return",
  "",
  "def list_dir(payload):",
  "    path = payload.get('path') or '.'",
  "    include_file_sizes = bool(payload.get('includeFileSizes', False))",
  "    include_child_dir_counts = bool(payload.get('includeChildDirCounts', False))",
  "    child_dir_count_limit = max(1, int(payload.get('childDirCountLimit', 100)))",
  "    max_child_dir_count_probes = max(0, int(payload.get('maxChildDirCountProbes', 2147483647)))",
  "    child_dir_count_probes = 0",
  "    child_dir_counts_complete = True",
  "    entries = []",
  "    with os.scandir(path) as iterator:",
  "        for entry in iterator:",
  "            if entry.name in ('.', '..'):",
  "                continue",
  "            full_path = os.path.join(path.rstrip('/'), entry.name) if path != '/' else '/' + entry.name",
  "            try:",
  "                is_directory = bool(entry.is_dir(follow_symlinks=False))",
  "            except OSError:",
  "                is_directory = False",
  "            size = 0",
  "            if include_file_sizes and not is_directory:",
  "                try:",
  "                    size = int(entry.stat(follow_symlinks=False).st_size)",
  "                except OSError:",
  "                    size = 0",
  "            child_entry_count = None",
  "            if include_child_dir_counts and is_directory:",
  "                if child_dir_count_probes < max_child_dir_count_probes:",
  "                    count = 0",
  "                    try:",
  "                        with os.scandir(full_path) as child_iterator:",
  "                            for child_entry in child_iterator:",
  "                                if child_entry.name in ('.', '..'):",
  "                                    continue",
  "                                count += 1",
  "                                if count > child_dir_count_limit:",
  "                                    break",
  "                        child_entry_count = count",
  "                        child_dir_count_probes += 1",
  "                    except OSError:",
  "                        child_entry_count = None",
  "                else:",
  "                    child_dir_counts_complete = False",
  "            entries.append({",
  "                'name': entry.name,",
  "                'path': full_path,",
  "                'isDirectory': is_directory,",
  "                'size': size,",
  "                'childEntryCount': child_entry_count,",
  "                'detailsLoaded': include_file_sizes,",
  "            })",
  "    entries.sort(key=lambda item: (not item['isDirectory'], item['name'].lower()))",
  "    return {",
  "        'entries': entries,",
  "        'childDirCountsComplete': child_dir_counts_complete,",
  "    }",
  "",
  "def read_file(payload):",
  "    path = payload['path']",
  "    offset = max(0, int(payload.get('offset') or 0))",
  "    max_bytes = max(0, int(payload.get('maxBytes') or 0))",
  "    with open(path, 'rb') as handle:",
  "        if offset:",
  "            handle.seek(offset)",
  "        content = handle.read(max_bytes) if max_bytes else handle.read()",
  "    stat_result = os.stat(path)",
  "    bytes_read = len(content)",
  "    next_offset = offset + bytes_read",
  "    return {",
  "        'path': path,",
  "        'contentBase64': base64.b64encode(content).decode('ascii'),",
  "        'metadata': {",
  "            'size': int(stat_result.st_size),",
  "            'modifiedTimeMs': int(stat_result.st_mtime * 1000),",
  "        },",
  "        'preview': {",
  "            'offset': offset,",
  "            'bytesRead': bytes_read,",
  "            'nextOffset': next_offset,",
  "            'truncated': bool(max_bytes and next_offset < int(stat_result.st_size)),",
  "        },",
  "    }",
  "",
  "def stat_path(payload):",
  "    path = payload['path']",
  "    stat_result = os.stat(path)",
  "    return {",
  "        'path': path,",
  "        'metadata': {",
  "            'size': int(stat_result.st_size),",
  "            'modifiedTimeMs': int(stat_result.st_mtime * 1000),",
  "        },",
  "    }",
  "",
  "def path_exists(payload):",
  "    path = payload['path']",
  "    return {",
  "        'path': path,",
  "        'exists': bool(os.path.exists(path)),",
  "    }",
  "",
  "def delete_file(payload):",
  "    path = payload['path']",
  "    os.unlink(path)",
  "    _notify_watch_sessions_for_path(path)",
  "    return {",
  "        'path': path,",
  "        'ok': True,",
  "    }",
  "",
  "def delete_directory(payload):",
  "    path = payload['path']",
  "    os.rmdir(path)",
  "    _notify_watch_sessions_for_path(path)",
  "    return {",
  "        'path': path,",
  "        'ok': True,",
  "    }",
  "",
  "def create_directory(payload):",
  "    path = payload['path']",
  "    os.mkdir(path)",
  "    _notify_watch_sessions_for_path(path)",
  "    return {",
  "        'path': path,",
  "        'ok': True,",
  "    }",
  "",
  "def write_file(payload):",
  "    path = payload['path']",
  "    data = base64.b64decode(payload['contentBase64'])",
  "    parent = os.path.dirname(path)",
  "    if parent:",
  "        os.makedirs(parent, exist_ok=True)",
  "    with open(path, 'wb') as handle:",
  "        handle.write(data)",
  "    stat_result = os.stat(path)",
  "    _notify_watch_sessions_for_path(path)",
  "    return {",
  "        'path': path,",
  "        'bytesWritten': len(data),",
  "        'modifiedTimeMs': int(stat_result.st_mtime * 1000),",
  "    }",
  "",
  "def watch_path(payload):",
  "    path = os.path.abspath(os.path.expanduser(payload.get('path') or '.'))",
  "    if not os.path.isdir(path):",
  "        raise RuntimeError(f'watch path is not a directory: {path}')",
  "    watch_id = str(payload.get('watchId') or uuid.uuid4().hex)",
  "    signature = _build_directory_signature(path)",
  "    WATCH_SESSIONS[watch_id] = {",
  "        'watchId': watch_id,",
  "        'path': path,",
  "        'lastSignature': signature,",
  "        'lastCheckedAtMs': _now_ms(),",
  "    }",
  "    _push_agent_status_event('watch created')",
  "    return {",
  "        'watchId': watch_id,",
  "        'path': path,",
  "        'signature': signature,",
  "        'checkedAtMs': WATCH_SESSIONS[watch_id]['lastCheckedAtMs'],",
  "    }",
  "",
  "def watch_read(payload):",
  "    watch_ids = payload.get('watchIds') or []",
  "    return {'events': _poll_watch_sessions(watch_ids)}",
  "",
  "def close_watch(payload):",
  "    watch_id = str(payload.get('watchId') or '')",
  "    existed = WATCH_SESSIONS.pop(watch_id, None) is not None",
  "    if existed:",
  "        _push_agent_status_event('watch closed')",
  "    return {'watchId': watch_id, 'existed': existed}",
  "",
  "def events_cursor(_payload):",
  "    return {'cursor': _agent_event_cursor()}",
  "",
  "def events_read(payload):",
  "    cursor = int(payload.get('cursor') or 0)",
  "    _poll_watch_sessions()",
  "    if cursor < AGENT_EVENT_BASE:",
  "        cursor = AGENT_EVENT_BASE",
  "    offset = max(0, cursor - AGENT_EVENT_BASE)",
  "    return {",
  "        'cursor': _agent_event_cursor(),",
  "        'events': AGENT_EVENTS[offset:],",
  "    }",
  "",
  "def create_terminal(payload):",
  "    requested_id = str(payload.get('terminalId') or '')",
  "    session_id = requested_id or uuid.uuid4().hex",
  "    existing = TERMINAL_SESSIONS.get(session_id)",
  "    if existing is not None:",
  "        existing['lastUsedAtMs'] = _now_ms()",
  "        return {",
  "            'sessionId': session_id,",
  "            'cwd': existing['cwd'],",
  "            'created': False,",
  "            'historySize': len(existing['completedCommands']),",
  "            'outputCursor': existing['outputBase'] + len(existing['visibleOutput']),",
  "            'completedCursor': existing['completedBase'] + len(existing['completedCommands']),",
  "            **_terminal_state_payload(existing),",
  "        }",
  "    cwd = _resolve_cwd(payload.get('cwd'))",
  "    master_fd, slave_fd = pty.openpty()",
  "    env = os.environ.copy()",
  "    env['PS1'] = '\\\\u@\\\\h:\\\\w\\\\$ '",
  "    process = subprocess.Popen(",
  "        ['bash', '--noprofile', '--norc', '-i'],",
  "        stdin=slave_fd,",
  "        stdout=slave_fd,",
  "        stderr=slave_fd,",
  "        cwd=cwd,",
  "        env=env,",
  "        close_fds=True,",
  "    )",
  "    os.close(slave_fd)",
  "    session = {",
  "        'cwd': cwd,",
  "        'createdAtMs': _now_ms(),",
  "        'lastUsedAtMs': _now_ms(),",
  "        'masterFd': master_fd,",
  "        'process': process,",
  "        'lock': threading.Lock(),",
  "        'lineBuffer': '',",
  "        'visibleOutput': '',",
  "        'outputBase': 0,",
  "        'completedCommands': [],",
  "        'completedBase': 0,",
  "        'pendingCommands': {},",
  "        'closed': False,",
  "        'shellExitCode': None,",
  "        'lastError': '',",
  "        'eventOutputCursor': 0,",
  "        'eventCompletedCursor': 0,",
  "    }",
  "    TERMINAL_SESSIONS[session_id] = session",
  "    reader = threading.Thread(target=_terminal_reader_loop, args=(session_id,), daemon=True)",
  "    session['reader'] = reader",
  "    reader.start()",
  "    time.sleep(0.05)",
  "    _push_terminal_event(session_id, session, 'terminal.created')",
  "    _push_agent_status_event('terminal created')",
  "    return {",
  "        'sessionId': session_id,",
  "        'cwd': cwd,",
  "        'created': True,",
  "        'historySize': 0,",
  "        'outputCursor': 0,",
  "        'completedCursor': 0,",
  "        **_terminal_state_payload(session),",
  "    }",
  "",
  "def terminal_input(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    command = payload.get('command') or ''",
  "    if not session_id:",
  "        raise RuntimeError('terminalId is required')",
  "    if not command:",
  "        raise RuntimeError('command is required')",
  "    session = TERMINAL_SESSIONS.get(session_id)",
  "    if session is None:",
  "        raise RuntimeError(f'terminal not found: {session_id}')",
  "    token = uuid.uuid4().hex",
  "    script = '\\n'.join([",
  "        command,",
  "        'CODE=$?',",
  "        f\"printf '\\\\n{CWD_MARKER}:{token}:%s\\\\n' \\\"$PWD\\\"\",",
  "        f\"printf '{EXIT_MARKER}:{token}:%s\\\\n' \\\"$CODE\\\"\",",
  "    ]) + '\\n'",
  "    with session['lock']:",
  "        if session['closed'] or session['process'].poll() is not None:",
  "            raise RuntimeError('terminal shell is closed')",
  "        os.write(session['masterFd'], script.encode('utf-8'))",
  "        session['pendingCommands'][token] = {",
  "            'token': token,",
  "            'cwd': session['cwd'],",
  "            'startedAtMs': _now_ms(),",
  "            'command': command,",
  "        }",
  "        session['lastUsedAtMs'] = _now_ms()",
  "        pending_count = len(session['pendingCommands'])",
  "        _push_terminal_event(session_id, session, 'terminal.update')",
  "        _push_agent_status_event('terminal input accepted')",
  "    return {",
  "        'sessionId': session_id,",
  "        'token': token,",
  "        'accepted': True,",
  "        'pendingCommandCount': pending_count,",
  "    }",
  "",
  "def terminal_write(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    data = payload.get('data') or ''",
  "    if not session_id:",
  "        raise RuntimeError('terminalId is required')",
  "    session = TERMINAL_SESSIONS.get(session_id)",
  "    if session is None:",
  "        raise RuntimeError(f'terminal not found: {session_id}')",
  "    with session['lock']:",
  "        if session['closed'] or session['process'].poll() is not None:",
  "            raise RuntimeError('terminal shell is closed')",
  "        os.write(session['masterFd'], data.encode('utf-8'))",
  "        session['lastUsedAtMs'] = _now_ms()",
  "        _push_terminal_event(session_id, session, 'terminal.update')",
  "    return {",
  "        'sessionId': session_id,",
  "        'accepted': True,",
  "        'bytesWritten': len(data.encode('utf-8'))",
  "    }",
  "",
  "def terminal_read(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    output_cursor = int(payload.get('outputCursor') or 0)",
  "    completed_cursor = int(payload.get('completedCursor') or 0)",
  "    session = TERMINAL_SESSIONS.get(session_id)",
  "    if session is None:",
  "        raise RuntimeError(f'terminal not found: {session_id}')",
  "    with session['lock']:",
  "        output_base = session['outputBase']",
  "        visible_output = session['visibleOutput']",
  "        if output_cursor < output_base:",
  "            output_cursor = output_base",
  "        offset = max(0, output_cursor - output_base)",
  "        output = visible_output[offset:]",
  "        next_output_cursor = output_base + len(visible_output)",
  "        completed_base = session['completedBase']",
  "        completed_commands = session['completedCommands']",
  "        if completed_cursor < completed_base:",
  "            completed_cursor = completed_base",
  "        completed_offset = max(0, completed_cursor - completed_base)",
  "        completed = completed_commands[completed_offset:]",
  "        next_completed_cursor = completed_base + len(completed_commands)",
  "        return {",
  "            'sessionId': session_id,",
  "            'output': output,",
  "            'outputCursor': next_output_cursor,",
  "            'completedCursor': next_completed_cursor,",
  "            'completed': completed,",
  "            'closed': bool(session['closed']),",
  "            'exitCode': session['shellExitCode'],",
  "            'cwd': session['cwd'],",
  "            **_terminal_state_payload(session),",
  "        }",
  "",
  "def terminal_subscribe(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    output_cursor = int(payload.get('outputCursor') or 0)",
  "    completed_cursor = int(payload.get('completedCursor') or 0)",
  "    session = TERMINAL_SESSIONS.get(session_id)",
  "    if session is None:",
  "        raise RuntimeError(f'terminal not found: {session_id}')",
  "    with session['lock']:",
  "        output_base = int(session.get('outputBase') or 0)",
  "        visible_output = session.get('visibleOutput') or ''",
  "        if output_cursor < output_base:",
  "            output_cursor = output_base",
  "        output_offset = max(0, output_cursor - output_base)",
  "        output = visible_output[output_offset:]",
  "        next_output_cursor = output_base + len(visible_output)",
  "        completed_base = int(session.get('completedBase') or 0)",
  "        completed_commands = session.get('completedCommands') or []",
  "        if completed_cursor < completed_base:",
  "            completed_cursor = completed_base",
  "        completed_offset = max(0, completed_cursor - completed_base)",
  "        completed = completed_commands[completed_offset:]",
  "        next_completed_cursor = completed_base + len(completed_commands)",
  "        session['lastUsedAtMs'] = _now_ms()",
  "        return {",
  "            'terminalId': session_id,",
  "            'cursor': _agent_event_cursor(),",
  "            'output': output,",
  "            'outputCursor': next_output_cursor,",
  "            'completed': completed,",
  "            'completedCursor': next_completed_cursor,",
  "            'closed': bool(session.get('closed')),",
  "            'exitCode': session.get('shellExitCode'),",
  "            'cwd': session.get('cwd') or '',",
  "            **_terminal_state_payload(session),",
  "        }",
  "",
  "def terminal_resize(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    rows = max(1, int(payload.get('rows') or 24))",
  "    cols = max(1, int(payload.get('cols') or 80))",
  "    session = TERMINAL_SESSIONS.get(session_id)",
  "    if session is None:",
  "        raise RuntimeError(f'terminal not found: {session_id}')",
  "    with session['lock']:",
  "        if session['closed'] or session['process'].poll() is not None:",
  "            raise RuntimeError('terminal shell is closed')",
  "        winsize = struct.pack('HHHH', rows, cols, 0, 0)",
  "        fcntl.ioctl(session['masterFd'], termios.TIOCSWINSZ, winsize)",
  "        session['lastUsedAtMs'] = _now_ms()",
  "        return {",
  "            'sessionId': session_id,",
  "            'rows': rows,",
  "            'cols': cols,",
  "            **_terminal_state_payload(session),",
  "        }",
  "",
  "def terminal_exec(payload):",
  "    create_result = create_terminal(payload)",
  "    session_id = create_result['sessionId']",
  "    input_result = terminal_input({",
  "        'terminalId': session_id,",
  "        'command': payload.get('command') or '',",
  "    })",
  "    token = input_result['token']",
  "    completed_cursor = create_result['completedCursor']",
  "    output_cursor = create_result['outputCursor']",
  "    start_time = time.time()",
  "    while True:",
  "        read_result = terminal_read({",
  "            'terminalId': session_id,",
  "            'outputCursor': output_cursor,",
  "            'completedCursor': completed_cursor,",
  "        })",
  "        output_cursor = read_result['outputCursor']",
  "        completed_cursor = read_result['completedCursor']",
  "        for item in read_result['completed']:",
  "            if item['token'] == token:",
  "                return {",
  "                    'sessionId': session_id,",
  "                    'cwd': item['cwd'],",
  "                    'exitCode': item['exitCode'],",
  "                    'output': read_result['output'],",
  "                    'created': bool(create_result.get('created')),",
  "                    'historySize': completed_cursor,",
  "                    'token': token,",
  "                }",
  "        if read_result['closed']:",
  "            raise RuntimeError('terminal shell closed before command completed')",
  "        if time.time() - start_time > 30:",
  "            raise RuntimeError('terminal exec timed out waiting for completion')",
  "        time.sleep(0.05)",
  "",
  "def close_terminal(payload):",
  "    session_id = str(payload.get('terminalId') or '')",
  "    session = TERMINAL_SESSIONS.pop(session_id, None)",
  "    if session is None:",
  "        return {",
  "            'sessionId': session_id,",
  "            'existed': False,",
  "        }",
  "    try:",
  "        if session['process'].poll() is None:",
  "            session['process'].terminate()",
  "    except OSError:",
  "        pass",
  "    session['closed'] = True",
  "    session['lastError'] = 'terminal closed'",
  "    _push_terminal_event(session_id, session, 'terminal.exit', session['lastError'])",
  "    _push_agent_status_event(session['lastError'])",
  "    try:",
  "        os.close(session['masterFd'])",
  "    except OSError:",
  "        pass",
  "    return {",
  "        'sessionId': session_id,",
  "        'existed': True,",
  "    }",
  "",
  "def shutdown(_payload):",
  "    for workspace_path, session in list(LSP_SESSIONS.items()):",
  "        try:",
  "            if session['process'].poll() is None:",
  "                session['process'].terminate()",
  "        except OSError:",
  "            pass",
  "        LSP_SESSIONS.pop(workspace_path, None)",
  "    for terminal_id, session in list(TERMINAL_SESSIONS.items()):",
  "        try:",
  "            if session['process'].poll() is None:",
  "                session['process'].terminate()",
  "        except OSError:",
  "            pass",
  "        try:",
  "            os.close(session['masterFd'])",
  "        except OSError:",
  "            pass",
  "        TERMINAL_SESSIONS.pop(terminal_id, None)",
  "    WATCH_SESSIONS.clear()",
  "    _push_agent_status_event('shutdown requested')",
  "    return {'shutdown': True}",
  "",
  "def health(_payload):",
  "    return _health_payload()",
  "",
  "def stats(_payload):",
  "    return _stats_payload()",
  "",
  "def ping(_payload):",
  "    return health(_payload)",
  "",
  "HANDLERS = {",
  "    'hello': hello,",
  "    'ping': ping,",
  "    'health': health,",
  "    'stats': stats,",
  "    'logLevel': log_level,",
  "    'listDir': list_dir,",
  "    'readFile': read_file,",
  "    'stat': stat_path,",
  "    'exists': path_exists,",
  "    'deleteFile': delete_file,",
  "    'deleteDirectory': delete_directory,",
  "    'createDirectory': create_directory,",
  "    'writeFile': write_file,",
  "    'eventsCursor': events_cursor,",
  "    'eventsRead': events_read,",
  "    'watchPath': watch_path,",
  "    'watchRead': watch_read,",
  "    'closeWatch': close_watch,",
  "    'ensureLsp': ensure_lsp,",
  "    'lspStatus': lsp_status,",
  "    'lspOpen': lsp_open,",
  "    'lspChange': lsp_change,",
  "    'lspSave': lsp_save,",
  "    'lspDiagnostics': lsp_diagnostics,",
  "    'lspHover': lsp_hover,",
  "    'lspDefinition': lsp_definition,",
  "    'lspCompletion': lsp_completion,",
  "    'lspReset': lsp_reset,",
  "    'lspDisconnect': lsp_disconnect,",
  "    'createTerminal': create_terminal,",
  "    'terminalSubscribe': terminal_subscribe,",
  "    'terminalInput': terminal_input,",
  "    'terminalRead': terminal_read,",
  "    'terminalWrite': terminal_write,",
  "    'terminalResize': terminal_resize,",
  "    'terminalExec': terminal_exec,",
  "    'terminalClose': close_terminal,",
  "    'closeTerminal': close_terminal,",
  "    'shutdown': shutdown,",
  "}",
  "",
  "for raw_line in sys.stdin:",
  "    raw_line = raw_line.strip()",
  "    if not raw_line:",
  "        continue",
  "    try:",
  "        request = json.loads(raw_line)",
  "        request_id = int(request['id'])",
  "        method = request['method']",
  "        params = request.get('params') or {}",
  "        handler = HANDLERS.get(method)",
  "        if not handler:",
  "            raise RuntimeError(f'unknown method: {method}')",
  "        result = handler(params)",
  "        response = {'id': request_id, 'ok': True, 'result': result}",
  "    except Exception as error:",
  "        response = {'id': request.get('id', -1) if 'request' in locals() else -1, 'ok': False, 'error': str(error)}",
  "    sys.stdout.write(json.dumps(response, ensure_ascii=False) + '\\n')",
  "    sys.stdout.flush()",
].join("\n");

const remoteAgentSessions = new Map<string, Promise<RemoteAgentSession>>();

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function environmentAgentKey(environment: EnvironmentRecord): string {
  return `${environment.id}::remote-agent`;
}

function remoteAgentPython(environment: EnvironmentRecord): string {
  return environment.preferredPythonPath ?? "python3";
}

function buildRemoteAgentRequestContext(method: string, params: Record<string, unknown>): RemoteAgentRequestContext {
  const context: RemoteAgentRequestContext = {};
  const remotePath = typeof params.path === "string" ? params.path : "";
  const workspacePath = typeof params.workspacePath === "string" ? params.workspacePath : "";
  const terminalId = typeof params.terminalId === "string" ? params.terminalId : "";
  const watchId = typeof params.watchId === "string" ? params.watchId : "";
  const outputCursor = Number.isFinite(Number(params.outputCursor)) ? Number(params.outputCursor) : undefined;
  const completedCursor = Number.isFinite(Number(params.completedCursor)) ? Number(params.completedCursor) : undefined;
  if (remotePath) {
    context.remotePath = remotePath;
  }
  if (workspacePath) {
    context.workspacePath = workspacePath;
  }
  if (terminalId) {
    context.terminalId = terminalId;
  }
  if (watchId) {
    context.watchId = watchId;
  }
  if (outputCursor !== undefined) {
    context.outputCursor = outputCursor;
  }
  if (completedCursor !== undefined) {
    context.completedCursor = completedCursor;
  }
  if (Array.isArray(params.watchIds)) {
    context.itemCount = params.watchIds.length;
  }
  if (!context.workspacePath && method.startsWith("lsp") && typeof params.workspacePath !== "string" && remotePath) {
    context.remotePath = remotePath;
  }
  return context;
}

function scheduleRemoteAgentDisposal(environment: EnvironmentRecord, cacheKey: string, session: RemoteAgentSession): void {
  const idleForMs = Date.now() - session.lastUsedAt;
  if (idleForMs < REMOTE_AGENT_IDLE_TIMEOUT_MS) {
    const waitMs = REMOTE_AGENT_IDLE_TIMEOUT_MS - idleForMs;
    perfLog("agent.idleScheduled", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      agentSessionId: session.agentSessionId || "pending",
      protocolVersion: session.protocolVersion || REMOTE_AGENT_PROTOCOL_VERSION,
      idleForMs,
      waitMs,
      pendingRequestCount: session.pending.size,
    });
    const timer = setTimeout(() => {
      const current = remoteAgentSessions.get(cacheKey);
      if (!current) {
        return;
      }
      void current.then((resolved) => {
        if (resolved !== session || resolved.pending.size > 0) {
          return;
        }
        if (Date.now() - resolved.lastUsedAt < REMOTE_AGENT_IDLE_TIMEOUT_MS) {
          scheduleRemoteAgentDisposal(environment, cacheKey, resolved);
          return;
        }
        void disposeRemoteAgent(environment, cacheKey, resolved, "idle timeout");
      });
    }, waitMs);
    timer.unref?.();
    return;
  }
  void disposeRemoteAgent(environment, cacheKey, session, "idle timeout");
}

async function disposeRemoteAgent(
  environment: EnvironmentRecord,
  cacheKey: string,
  session: RemoteAgentSession,
  reason: string,
  options: {
    skipRemoteShutdown?: boolean;
  } = {},
): Promise<void> {
  if (remoteAgentSessions.get(cacheKey)) {
    remoteAgentSessions.delete(cacheKey);
  }
  for (const pending of session.pending.values()) {
    pending.reject(new Error(`remote agent disposed: ${reason}`));
  }
  session.pending.clear();
  if (!options.skipRemoteShutdown) {
    try {
      await remoteAgentRequest(environment, "shutdown", {}, session);
    } catch {
      // ignore shutdown errors during local teardown
    }
  }
  try {
    session.stream.close();
  } catch {
    // ignore
  }
  await releaseSshLease(environment, session.lease, {
    logLabel: "shared-agent",
    keepaliveInterval: 1000,
    readyTimeoutMs: 15000,
  });
  perfLog("agent.dispose", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    cacheKey,
    agentSessionId: session.agentSessionId,
    protocolVersion: session.protocolVersion,
    reason,
    lifetimeMs: Date.now() - session.createdAt,
  });
}

function attachRemoteAgentHandlers(environment: EnvironmentRecord, cacheKey: string, session: RemoteAgentSession): void {
  session.stream.on("data", (chunk: Buffer) => {
    session.recvBuffer += chunk.toString("utf8");
    while (true) {
      const newlineIndex = session.recvBuffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      const line = session.recvBuffer.slice(0, newlineIndex).trim();
      session.recvBuffer = session.recvBuffer.slice(newlineIndex + 1);
      if (!line) {
        continue;
      }
      let payload: RemoteAgentResponse;
      try {
        payload = JSON.parse(line) as RemoteAgentResponse;
      } catch (error) {
        perfLog("agent.parse.error", {
          environmentId: environment.id,
          hostAlias: environment.hostAlias,
          cacheKey,
          message: error instanceof Error ? error.message : String(error),
          line: trimLogText(line),
        });
        continue;
      }
      const pending = session.pending.get(payload.id);
      if (!pending) {
        continue;
      }
      session.pending.delete(payload.id);
      if (!payload.ok) {
        pending.reject(new Error(payload.error || "remote agent request failed"));
      } else {
        pending.resolve(payload.result);
      }
      if (session.pending.size === 0) {
        session.lastUsedAt = Date.now();
        scheduleRemoteAgentDisposal(environment, cacheKey, session);
      }
    }
  });
  session.stream.stderr.on("data", (chunk: Buffer) => {
    perfLog("agent.stderr", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      message: trimLogText(chunk.toString("utf8")),
    });
  });
  session.stream.on("close", () => {
    if (remoteAgentSessions.get(cacheKey)) {
      remoteAgentSessions.delete(cacheKey);
    }
    for (const pending of session.pending.values()) {
      pending.reject(new Error("remote agent stream closed"));
    }
    session.pending.clear();
    void releaseSshLease(environment, session.lease, {
      logLabel: "shared-agent",
      keepaliveInterval: 1000,
      readyTimeoutMs: 15000,
    });
    perfLog("agent.closed", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      agentSessionId: session.agentSessionId,
      protocolVersion: session.protocolVersion,
      lifetimeMs: Date.now() - session.createdAt,
    });
  });
}

async function startRemoteAgent(environment: EnvironmentRecord): Promise<RemoteAgentSession> {
  const cacheKey = environmentAgentKey(environment);
  const existing = remoteAgentSessions.get(cacheKey);
  perfLog("agent.start.requested", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    cacheKey,
    cacheHas: Boolean(existing),
    cacheSize: remoteAgentSessions.size,
    pythonPath: remoteAgentPython(environment),
  });
  if (existing) {
    const session = await existing;
    perfLog("agent.reuse", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      reason: "existing-session-promise",
      agentSessionId: session.agentSessionId || "pending",
      protocolVersion: session.protocolVersion || REMOTE_AGENT_PROTOCOL_VERSION,
      ageMs: Date.now() - session.createdAt,
      idleForMs: Date.now() - session.lastUsedAt,
      pendingRequestCount: session.pending.size,
    });
    return session;
  }

  perfLog("agent.start.miss", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    cacheKey,
    pythonPath: remoteAgentPython(environment),
  });
  const pending = (async () => {
    const startedAt = Date.now();
    const lease = await acquireSshLease(environment, {
      logLabel: "shared-agent",
      keepaliveInterval: 1000,
      readyTimeoutMs: 15000,
    });
    const command = `${remoteAgentPython(environment)} -u -c ${shellEscape(REMOTE_AGENT_COMMAND)}`;
    perfLog("agent.start.command", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      pythonPath: remoteAgentPython(environment),
      command,
    });
    const stream = await new Promise<ClientChannel>((resolve, reject) => {
      lease.conn.exec(command, (error, channel) => {
        if (error || !channel) {
          reject(error ?? new Error("failed to start remote agent"));
          return;
        }
        resolve(channel);
      });
    });
    const session: RemoteAgentSession = {
      environment,
      lease,
      stream,
      cacheKey,
      agentSessionId: "",
      protocolVersion: "",
      recvBuffer: "",
      nextId: 1,
      pending: new Map(),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      lastHealthAt: 0,
    };
    attachRemoteAgentHandlers(environment, cacheKey, session);
    const hello = (await remoteAgentRequest(environment, "hello", {}, session)) as RemoteAgentHelloResult;
    if (!hello?.ok || hello.protocolVersion !== REMOTE_AGENT_PROTOCOL_VERSION) {
      throw new Error(
        `remote agent protocol mismatch: local=${REMOTE_AGENT_PROTOCOL_VERSION} remote=${hello?.protocolVersion || "unknown"}`,
      );
    }
    session.agentSessionId = hello.agentSessionId;
    session.protocolVersion = hello.protocolVersion;
    perfLog("agent.handshake", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      agentSessionId: session.agentSessionId,
      protocolVersion: session.protocolVersion,
      capabilities: hello.capabilities,
      elapsedMs: Date.now() - startedAt,
    });
    perfLog("agent.start", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      agentSessionId: session.agentSessionId,
      protocolVersion: session.protocolVersion,
      elapsedMs: Date.now() - startedAt,
    });
    return session;
  })();

  remoteAgentSessions.set(cacheKey, pending);
  try {
    return await pending;
  } catch (error) {
    remoteAgentSessions.delete(cacheKey);
    perfLog("agent.start.error", {
      environmentId: environment.id,
      hostAlias: environment.hostAlias,
      cacheKey,
      pythonPath: remoteAgentPython(environment),
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function remoteAgentRequest(
  environment: EnvironmentRecord,
  method: string,
  params: Record<string, unknown>,
  existingSession?: RemoteAgentSession,
): Promise<unknown> {
  if (!REMOTE_AGENT_FILES_ENABLED && !REMOTE_AGENT_TERMINAL_ENABLED && !REMOTE_AGENT_LSP_ENABLED) {
    throw new Error("remote agent is disabled");
  }
  const session = existingSession ?? (await startRemoteAgent(environment));
  const id = session.nextId++;
  const request: RemoteAgentRequest = { id, method, params };
  const startedAt = Date.now();
  const requestId = `${session.agentSessionId || "pending"}:${id}`;
  const context = buildRemoteAgentRequestContext(method, params);
  perfLog("agent.request", {
    environmentId: environment.id,
    hostAlias: environment.hostAlias,
    cacheKey: session.cacheKey,
    id,
    requestId,
    method,
    agentSessionId: session.agentSessionId || "pending",
    protocolVersion: session.protocolVersion || REMOTE_AGENT_PROTOCOL_VERSION,
    pendingRequestCount: session.pending.size + 1,
    ...context,
  });
  const promise = new Promise<unknown>((resolve, reject) => {
    session.pending.set(id, {
      resolve: (value) => {
        perfLog("agent.response", {
          environmentId: environment.id,
          hostAlias: environment.hostAlias,
          cacheKey: session.cacheKey,
          id,
          requestId,
          method,
          agentSessionId: session.agentSessionId,
          protocolVersion: session.protocolVersion,
          elapsedMs: Date.now() - startedAt,
          pendingRequestCount: session.pending.size,
          ...context,
        });
        resolve(value);
      },
      reject: (reason) => {
        perfLog("agent.response.error", {
          environmentId: environment.id,
          hostAlias: environment.hostAlias,
          cacheKey: session.cacheKey,
          id,
          requestId,
          method,
          agentSessionId: session.agentSessionId,
          protocolVersion: session.protocolVersion,
          elapsedMs: Date.now() - startedAt,
          message: reason instanceof Error ? reason.message : String(reason),
          pendingRequestCount: session.pending.size,
          ...context,
        });
        reject(reason);
      },
      startedAt,
      method,
    });
  });
  session.stream.write(`${JSON.stringify(request)}\n`);
  return promise;
}

export function isRemoteAgentEnabled(): boolean {
  return REMOTE_AGENT_FILES_ENABLED;
}

export function isRemoteAgentTerminalEnabled(): boolean {
  return REMOTE_AGENT_TERMINAL_ENABLED;
}

export function isRemoteAgentLspEnabled(): boolean {
  return REMOTE_AGENT_LSP_ENABLED;
}

function isAgentHealthResult(value: unknown): value is RemoteAgentHealthResult {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { ok?: unknown }).ok === "boolean" &&
      typeof (value as { status?: unknown }).status === "string" &&
      typeof (value as { protocolVersion?: unknown }).protocolVersion === "string" &&
      typeof (value as { agentSessionId?: unknown }).agentSessionId === "string" &&
      typeof (value as { logLevel?: unknown }).logLevel === "string" &&
      typeof (value as { terminalSessionCount?: unknown }).terminalSessionCount === "number" &&
      typeof (value as { lspSessionCount?: unknown }).lspSessionCount === "number" &&
      typeof (value as { watchSessionCount?: unknown }).watchSessionCount === "number",
  );
}

function buildLocalAgentStats(session: RemoteAgentSession, remoteHealth?: RemoteAgentHealthResult) {
  return {
    cacheKey: session.cacheKey,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    lastHealthAt: session.lastHealthAt,
    pendingRequestCount: session.pending.size,
    remote:
      remoteHealth ?? {
        ok: true,
        status: "online",
        protocolVersion: session.protocolVersion || REMOTE_AGENT_PROTOCOL_VERSION,
        agentSessionId: session.agentSessionId || "unknown",
        logLevel: "info",
        nowMs: Date.now(),
        startedAtMs: session.createdAt,
        uptimeMs: Date.now() - session.createdAt,
        terminalSessionCount: 0,
        lspSessionCount: 0,
        watchSessionCount: 0,
        recentErrors: [],
      },
  };
}

export async function disposeAllRemoteAgents(reason = "manual cleanup"): Promise<void> {
  const sessions = [...remoteAgentSessions.entries()];
  await Promise.all(
    sessions.map(async ([cacheKey, pending]) => {
      try {
        const session = await pending;
        await disposeRemoteAgent(session.environment, cacheKey, session, reason);
      } catch {
        remoteAgentSessions.delete(cacheKey);
      }
    }),
  );
}

export async function getRemoteAgentHealth(environment: EnvironmentRecord): Promise<RemoteAgentHealthResult> {
  const session = await startRemoteAgent(environment);
  const result = (await remoteAgentRequest(environment, "health", {}, session)) as RemoteAgentHealthResult;
  session.lastHealthAt = Date.now();
  return result;
}

export async function pingRemoteAgent(environment: EnvironmentRecord): Promise<RemoteAgentHealthResult> {
  const session = await startRemoteAgent(environment);
  const result = (await remoteAgentRequest(environment, "ping", {}, session)) as RemoteAgentHealthResult;
  session.lastHealthAt = Date.now();
  return result;
}

export async function getRemoteAgentStats(environment: EnvironmentRecord): Promise<RemoteAgentStatsResult> {
  const session = await startRemoteAgent(environment);
  const result = (await remoteAgentRequest(environment, "stats", {}, session)) as RemoteAgentStatsResult;
  session.lastHealthAt = Date.now();
  return result;
}

export async function getRemoteAgentLogLevel(environment: EnvironmentRecord): Promise<RemoteAgentLogLevelResult> {
  const session = await startRemoteAgent(environment);
  const result = (await remoteAgentRequest(environment, "logLevel", {}, session)) as RemoteAgentLogLevelResult;
  session.lastHealthAt = Date.now();
  return result;
}

export async function setRemoteAgentLogLevel(
  environment: EnvironmentRecord,
  level: RemoteAgentLogLevelResult["level"],
): Promise<RemoteAgentLogLevelResult> {
  const session = await startRemoteAgent(environment);
  const result = (await remoteAgentRequest(environment, "logLevel", { level }, session)) as RemoteAgentLogLevelResult;
  session.lastHealthAt = Date.now();
  return result;
}

export async function shutdownRemoteAgent(environment: EnvironmentRecord, reason = "manual shutdown"): Promise<boolean> {
  const cacheKey = environmentAgentKey(environment);
  const existing = remoteAgentSessions.get(cacheKey);
  if (!existing) {
    return false;
  }
  const session = await existing;
  await remoteAgentRequest(environment, "shutdown", {}, session);
  await disposeRemoteAgent(environment, cacheKey, session, reason, {
    skipRemoteShutdown: true,
  });
  return true;
}

export async function getLocalRemoteAgentStats(
  environment?: EnvironmentRecord,
): Promise<
  Array<{
    environmentId: string;
    hostAlias: string;
    cacheKey: string;
    createdAt: number;
    lastUsedAt: number;
    lastHealthAt: number;
    pendingRequestCount: number;
    remote: RemoteAgentHealthResult;
  }>
> {
  const stats: Array<{
    environmentId: string;
    hostAlias: string;
    cacheKey: string;
    createdAt: number;
    lastUsedAt: number;
    lastHealthAt: number;
    pendingRequestCount: number;
    remote: RemoteAgentHealthResult;
  }> = [];
  for (const [cacheKey, pending] of remoteAgentSessions.entries()) {
    try {
      const session = await pending;
      if (environment && session.environment.id !== environment.id) {
        continue;
      }
      let remoteHealth: RemoteAgentHealthResult | undefined;
      try {
        const payload = await remoteAgentRequest(session.environment, "health", {}, session);
        if (isAgentHealthResult(payload)) {
          remoteHealth = payload;
          session.lastHealthAt = Date.now();
        }
      } catch (error) {
        remoteHealth = {
          ok: false,
          status: "degraded",
          protocolVersion: session.protocolVersion || REMOTE_AGENT_PROTOCOL_VERSION,
          agentSessionId: session.agentSessionId || "unknown",
          logLevel: "info",
          nowMs: Date.now(),
          startedAtMs: session.createdAt,
          uptimeMs: Date.now() - session.createdAt,
          terminalSessionCount: 0,
          lspSessionCount: 0,
          watchSessionCount: 0,
          recentErrors: [error instanceof Error ? error.message : String(error)],
        };
      }
      stats.push({
        environmentId: session.environment.id,
        hostAlias: session.environment.hostAlias,
        ...buildLocalAgentStats(session, remoteHealth),
      });
    } catch {
      // ignore sessions that failed to initialize
    }
  }
  return stats;
}

export async function listDirectoryViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
  options: ListRemoteDirectoryOptions = {},
): Promise<RemoteAgentListDirResult> {
  const result = (await remoteAgentRequest(environment, "listDir", {
    path: remotePath,
    includeFileSizes: options.includeFileSizes ?? false,
    includeChildDirCounts: options.includeChildDirCounts ?? false,
    childDirCountLimit: options.childDirCountLimit ?? 100,
    maxChildDirCountProbes: options.maxChildDirCountProbes ?? 2147483647,
  })) as RemoteAgentListDirResult;
  return {
    entries: result.entries ?? [],
    childDirCountsComplete: result.childDirCountsComplete !== false,
  };
}

export async function readFileViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
  options: {
    offset?: number;
    maxBytes?: number;
  } = {},
): Promise<RemoteTextFile> {
  const result = (await remoteAgentRequest(environment, "readFile", {
    path: remotePath,
    offset: options.offset ?? 0,
    maxBytes: options.maxBytes ?? 0,
  })) as {
    path: string;
    contentBase64: string;
    metadata: RemoteFileMetadata;
    preview?: {
      offset: number;
      bytesRead: number;
      nextOffset: number;
      truncated: boolean;
    };
  };
  return {
    path: result.path,
    content: Buffer.from(result.contentBase64, "base64").toString("utf8"),
    metadata: result.metadata,
    preview: result.preview,
  };
}

export async function statPathViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<RemoteFileMetadata> {
  const result = (await remoteAgentRequest(environment, "stat", {
    path: remotePath,
  })) as RemoteAgentStatResult;
  return result.metadata;
}

export async function pathExistsViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<boolean> {
  const result = (await remoteAgentRequest(environment, "exists", {
    path: remotePath,
  })) as RemoteAgentExistsResult;
  return Boolean(result.exists);
}

export async function deleteFileViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  await remoteAgentRequest(environment, "deleteFile", {
    path: remotePath,
  }) as RemoteAgentPathMutationResult;
}

export async function deleteDirectoryViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  await remoteAgentRequest(environment, "deleteDirectory", {
    path: remotePath,
  }) as RemoteAgentPathMutationResult;
}

export async function createDirectoryViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
): Promise<void> {
  await remoteAgentRequest(environment, "createDirectory", {
    path: remotePath,
  }) as RemoteAgentPathMutationResult;
}

export async function writeFileViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
  content: string,
): Promise<RemoteFileWriteResult> {
  return (await remoteAgentRequest(environment, "writeFile", {
    path: remotePath,
    contentBase64: Buffer.from(content, "utf8").toString("base64"),
  })) as RemoteFileWriteResult;
}

export async function watchDirectoryViaRemoteAgent(
  environment: EnvironmentRecord,
  remotePath: string,
  watchId?: string,
): Promise<{ watchId: string; path: string; signature: string; checkedAtMs: number }> {
  return (await remoteAgentRequest(environment, "watchPath", {
    path: remotePath,
    watchId: watchId ?? "",
  })) as { watchId: string; path: string; signature: string; checkedAtMs: number };
}

export async function readDirectoryWatchViaRemoteAgent(
  environment: EnvironmentRecord,
  watchIds: string[],
): Promise<{ events: RemoteAgentWatchEvent[] }> {
  return (await remoteAgentRequest(environment, "watchRead", {
    watchIds,
  })) as { events: RemoteAgentWatchEvent[] };
}

export async function closeDirectoryWatchViaRemoteAgent(
  environment: EnvironmentRecord,
  watchId: string,
): Promise<{ watchId: string; existed: boolean }> {
  return (await remoteAgentRequest(environment, "closeWatch", {
    watchId,
  })) as { watchId: string; existed: boolean };
}

export async function getAgentEventCursorViaRemoteAgent(
  environment: EnvironmentRecord,
): Promise<{ cursor: number }> {
  return (await remoteAgentRequest(environment, "eventsCursor", {})) as { cursor: number };
}

export async function readAgentEventsViaRemoteAgent(
  environment: EnvironmentRecord,
  cursor: number,
): Promise<{ cursor: number; events: RemoteAgentBusEvent[] }> {
  return (await remoteAgentRequest(environment, "eventsRead", {
    cursor,
  })) as { cursor: number; events: RemoteAgentBusEvent[] };
}

export async function createTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  cwd: string,
): Promise<RemoteAgentTerminalCreateResult> {
  return (await remoteAgentRequest(environment, "createTerminal", {
    terminalId,
    cwd,
  })) as RemoteAgentTerminalCreateResult;
}

export async function writeTerminalInputViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  command: string,
): Promise<RemoteAgentTerminalInputResult> {
  return (await remoteAgentRequest(environment, "terminalInput", {
    terminalId,
    command,
  })) as RemoteAgentTerminalInputResult;
}

export async function writeTerminalDataViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  data: string,
): Promise<{ sessionId: string; accepted: boolean; bytesWritten: number }> {
  return (await remoteAgentRequest(environment, "terminalWrite", {
    terminalId,
    data,
  })) as { sessionId: string; accepted: boolean; bytesWritten: number };
}

export async function readTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  outputCursor: number,
  completedCursor: number,
): Promise<RemoteAgentTerminalReadResult> {
  return (await remoteAgentRequest(environment, "terminalRead", {
    terminalId,
    outputCursor,
    completedCursor,
  })) as RemoteAgentTerminalReadResult;
}

export async function subscribeTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  outputCursor: number,
  completedCursor: number,
): Promise<RemoteAgentTerminalSubscribeResult> {
  return (await remoteAgentRequest(environment, "terminalSubscribe", {
    terminalId,
    outputCursor,
    completedCursor,
  })) as RemoteAgentTerminalSubscribeResult;
}

export async function execTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  command: string,
  cwd: string,
): Promise<RemoteAgentTerminalExecResult> {
  return (await remoteAgentRequest(environment, "terminalExec", {
    terminalId,
    command,
    cwd,
  })) as RemoteAgentTerminalExecResult;
}

export async function closeTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
): Promise<{ sessionId: string; existed: boolean }> {
  return (await remoteAgentRequest(environment, "closeTerminal", {
    terminalId,
  })) as { sessionId: string; existed: boolean };
}

export async function resizeTerminalViaRemoteAgent(
  environment: EnvironmentRecord,
  terminalId: string,
  rows: number,
  cols: number,
): Promise<{ sessionId: string; rows: number; cols: number; state: "ready" | "closed"; lastError: string }> {
  return (await remoteAgentRequest(environment, "terminalResize", {
    terminalId,
    rows,
    cols,
  })) as { sessionId: string; rows: number; cols: number; state: "ready" | "closed"; lastError: string };
}

export async function ensureLspViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
): Promise<{ status: RemoteAgentLspStatus }> {
  return (await remoteAgentRequest(environment, "ensureLsp", {
    workspacePath,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as { status: RemoteAgentLspStatus };
}

export async function getLspStatusViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
): Promise<{ status: RemoteAgentLspStatus }> {
  return (await remoteAgentRequest(environment, "lspStatus", {
    workspacePath,
  })) as { status: RemoteAgentLspStatus };
}

export async function openLspDocumentViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
  content: string,
  languageId: string,
): Promise<RemoteAgentLspOpenResult> {
  return (await remoteAgentRequest(environment, "lspOpen", {
    workspacePath,
    path: remotePath,
    content,
    languageId,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspOpenResult;
}

export async function changeLspDocumentViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
  content: string,
  languageId = "python",
): Promise<RemoteAgentLspOpenResult> {
  return (await remoteAgentRequest(environment, "lspChange", {
    workspacePath,
    path: remotePath,
    content,
    languageId,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspOpenResult;
}

export async function saveLspDocumentViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
): Promise<RemoteAgentLspSaveResult> {
  return (await remoteAgentRequest(environment, "lspSave", {
    workspacePath,
    path: remotePath,
  })) as RemoteAgentLspSaveResult;
}

export async function getLspDiagnosticsViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
): Promise<RemoteAgentLspOpenResult> {
  return (await remoteAgentRequest(environment, "lspDiagnostics", {
    workspacePath,
    path: remotePath,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspOpenResult;
}

export async function resetLspViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
): Promise<{ reset: boolean }> {
  return (await remoteAgentRequest(environment, "lspReset", {
    workspacePath,
  })) as { reset: boolean };
}

export async function disconnectLspViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
): Promise<{ disconnected: boolean; status: RemoteAgentLspStatus }> {
  return (await remoteAgentRequest(environment, "lspDisconnect", {
    workspacePath,
  })) as { disconnected: boolean; status: RemoteAgentLspStatus };
}

export async function hoverViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
  position: LspPosition,
): Promise<RemoteAgentLspHoverResult> {
  return (await remoteAgentRequest(environment, "lspHover", {
    workspacePath,
    path: remotePath,
    position,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspHoverResult;
}

export async function definitionViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
  position: LspPosition,
): Promise<RemoteAgentLspDefinitionResult> {
  return (await remoteAgentRequest(environment, "lspDefinition", {
    workspacePath,
    path: remotePath,
    position,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspDefinitionResult;
}

export async function completionViaRemoteAgent(
  environment: EnvironmentRecord,
  workspacePath: string,
  remotePath: string,
  position: LspPosition,
): Promise<RemoteAgentLspCompletionResult> {
  return (await remoteAgentRequest(environment, "lspCompletion", {
    workspacePath,
    path: remotePath,
    position,
    hostAlias: environment.hostAlias,
    pythonPath: environment.preferredPythonPath ?? "python3",
  })) as RemoteAgentLspCompletionResult;
}

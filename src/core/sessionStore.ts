import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EnvironmentSessionState } from "./types";

export const DEFAULT_SESSION_STORE_PATH = join(process.cwd(), ".local", "environment-sessions.json");

interface SessionStorePayload {
  lastSelectedId?: string;
  sessions: Record<string, EnvironmentSessionState>;
}

function defaultPayload(): SessionStorePayload {
  return {
    sessions: {},
  };
}

export function loadSessionStore(storePath = DEFAULT_SESSION_STORE_PATH): SessionStorePayload {
  if (!existsSync(storePath)) {
    return defaultPayload();
  }
  const raw = readFileSync(storePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<SessionStorePayload>;
  return {
    lastSelectedId: parsed.lastSelectedId,
    sessions: parsed.sessions ?? {},
  };
}

export function saveSessionStore(payload: SessionStorePayload, storePath = DEFAULT_SESSION_STORE_PATH): void {
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, JSON.stringify(payload, null, 2), "utf8");
}

export function getEnvironmentSession(
  environmentId: string,
  storePath = DEFAULT_SESSION_STORE_PATH,
): EnvironmentSessionState | null {
  const payload = loadSessionStore(storePath);
  return payload.sessions[environmentId] ?? null;
}

export function setEnvironmentSession(
  environmentId: string,
  session: EnvironmentSessionState,
  storePath = DEFAULT_SESSION_STORE_PATH,
): SessionStorePayload {
  const payload = loadSessionStore(storePath);
  payload.sessions[environmentId] = session;
  saveSessionStore(payload, storePath);
  return payload;
}

export function setLastSelectedEnvironment(
  environmentId: string | undefined,
  storePath = DEFAULT_SESSION_STORE_PATH,
): SessionStorePayload {
  const payload = loadSessionStore(storePath);
  payload.lastSelectedId = environmentId;
  saveSessionStore(payload, storePath);
  return payload;
}

// 添加新的函数：删除指定环境的 session
export function deleteEnvironmentSession(
  environmentId: string,
  storePath = DEFAULT_SESSION_STORE_PATH,
): SessionStorePayload {
  const payload = loadSessionStore(storePath);
  delete payload.sessions[environmentId];
  saveSessionStore(payload, storePath);
  return payload;
}

// 添加新的函数：清除所有 sessions
export function clearAllSessions(storePath = DEFAULT_SESSION_STORE_PATH): void {
  const payload = loadSessionStore(storePath);
  payload.sessions = {};
  payload.lastSelectedId = undefined;
  saveSessionStore(payload, storePath);
}

// 添加新的函数：获取最后选中的环境ID
export function getLastSelectedEnvironment(
  storePath = DEFAULT_SESSION_STORE_PATH,
): string | undefined {
  const payload = loadSessionStore(storePath);
  return payload.lastSelectedId;
}

// 添加新的函数：获取所有有 session 的环境ID列表
export function getSessionEnvironmentIds(
  storePath = DEFAULT_SESSION_STORE_PATH,
): string[] {
  const payload = loadSessionStore(storePath);
  return Object.keys(payload.sessions);
}

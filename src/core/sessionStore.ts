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

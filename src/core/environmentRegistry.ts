import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { EnvironmentRecord, ImportedSshProfile } from "./types";

export const DEFAULT_REGISTRY_PATH = join(process.cwd(), ".local", "environments.json");

function makeEnvironmentId(profile: ImportedSshProfile): string {
  return `${profile.sourceConfigPath}::${profile.hostAlias}::${profile.startDir ?? ""}`;
}

function labelForProfile(profile: ImportedSshProfile): string {
  return `${profile.hostAlias} (${profile.hostName}:${profile.port ?? 22})`;
}

function makeCredentialRef(profile: ImportedSshProfile): string {
  return `${makeEnvironmentId(profile)}::password`;
}

export function toEnvironmentRecord(profile: ImportedSshProfile): EnvironmentRecord {
  return {
    id: makeEnvironmentId(profile),
    label: labelForProfile(profile),
    source: "imported",
    sourceConfigPath: profile.sourceConfigPath,
    hostAlias: profile.hostAlias,
    hostName: profile.hostName,
    user: profile.user ?? "",
    port: profile.port ?? 22,
    proxyJump: profile.proxyJump,
    authMode: profile.importedPassword ? "password" : "auto",
    defaultWorkspacePath: profile.startDir,
    credentialRef: profile.importedPassword ? makeCredentialRef(profile) : undefined,
    hasSecret: Boolean(profile.importedPassword),
    importedAt: profile.importedAt,
  };
}

export function saveEnvironmentRegistry(
  records: EnvironmentRecord[],
  registryPath = DEFAULT_REGISTRY_PATH,
): void {
  mkdirSync(dirname(registryPath), { recursive: true });
  writeFileSync(registryPath, JSON.stringify(records, null, 2), "utf8");
}

export function loadEnvironmentRegistry(
  registryPath = DEFAULT_REGISTRY_PATH,
): EnvironmentRecord[] {
  if (!existsSync(registryPath)) {
    return [];
  }
  const raw = readFileSync(registryPath, "utf8");
  return JSON.parse(raw) as EnvironmentRecord[];
}

export function mergeImportedProfiles(
  current: EnvironmentRecord[],
  imported: ImportedSshProfile[],
): EnvironmentRecord[] {
  const merged = new Map<string, EnvironmentRecord>();

  for (const record of current) {
    merged.set(record.id, record);
  }

  for (const profile of imported) {
    const next = toEnvironmentRecord(profile);
    const existing = merged.get(next.id);
    merged.set(next.id, {
      ...existing,
      ...next,
      lastUsedAt: existing?.lastUsedAt,
      preferredPythonPath: existing?.preferredPythonPath,
      credentialRef: next.credentialRef ?? existing?.credentialRef,
      hasSecret: next.hasSecret || existing?.hasSecret,
    });
  }

  return [...merged.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function markEnvironmentUsed(
  environments: EnvironmentRecord[],
  envId: string,
): EnvironmentRecord[] {
  const now = new Date().toISOString();
  return environments.map((item) =>
    item.id === envId
      ? {
          ...item,
          lastUsedAt: now,
        }
      : item,
  );
}

export function stripImportedPasswords(records: EnvironmentRecord[]): EnvironmentRecord[] {
  return records.map((record) => ({
    ...record,
    importedPassword: undefined,
  }));
}

// 添加新的函数：验证环境记录的有效性
export function isValidEnvironmentRecord(record: EnvironmentRecord): boolean {
  return Boolean(
    record &&
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.hostAlias === "string" &&
    record.hostAlias.length > 0 &&
    typeof record.hostName === "string" &&
    record.hostName.length > 0 &&
    typeof record.user === "string" &&
    record.user.length > 0 &&
    typeof record.port === "number" &&
    record.port > 0 &&
    record.port <= 65535
  );
}

// 添加新的函数：过滤出有效的环境记录
export function filterValidEnvironments(records: EnvironmentRecord[]): EnvironmentRecord[] {
  return records.filter(isValidEnvironmentRecord);
}

// 添加新的函数：根据ID查找环境
export function findEnvironmentById(
  records: EnvironmentRecord[],
  id: string,
): EnvironmentRecord | undefined {
  return records.find((item) => item.id === id);
}

// 添加新的函数：删除指定ID的环境
export function removeEnvironment(
  records: EnvironmentRecord[],
  envId: string,
): EnvironmentRecord[] {
  return records.filter((item) => item.id !== envId);
}

// 添加新的函数：清空所有环境
export function clearAllEnvironments(): EnvironmentRecord[] {
  return [];
}

// 添加新的函数：获取最近使用的环境
export function getRecentEnvironments(
  records: EnvironmentRecord[],
  limit: number = 5,
): EnvironmentRecord[] {
  return [...records]
    .filter((item) => item.lastUsedAt)
    .sort((a, b) => {
      const aTime = new Date(a.lastUsedAt ?? "").getTime();
      const bTime = new Date(b.lastUsedAt ?? "").getTime();
      return bTime - aTime;
    })
    .slice(0, limit);
}

// 添加新的函数：更新环境信息
export function updateEnvironment(
  records: EnvironmentRecord[],
  envId: string,
  updates: Partial<EnvironmentRecord>,
): EnvironmentRecord[] {
  return records.map((item) =>
    item.id === envId ? { ...item, ...updates } : item
  );
}

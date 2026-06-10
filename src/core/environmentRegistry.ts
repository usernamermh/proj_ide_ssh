import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { EnvironmentRecord, ImportedSshProfile } from "./types";

export const DEFAULT_REGISTRY_PATH = join(process.cwd(), ".local", "environments.json");

function makeEnvironmentId(profile: ImportedSshProfile): string {
  // ID由 sourceConfigPath + Host 唯一确定
  return `${profile.sourceConfigPath}::${profile.hostAlias}`;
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

  // 先检查导入的配置中是否有重复的Host
  const seenHosts = new Set<string>();
  for (const profile of imported) {
    const key = `${profile.sourceConfigPath}::${profile.hostAlias}`;
    if (seenHosts.has(key)) {
      throw new Error(
        `Duplicate Host "${profile.hostAlias}" found in ${profile.sourceConfigPath}. ` +
        `Each Host must be unique within a config file.`,
      );
    }
    seenHosts.add(key);
  }

  for (const record of current) {
    merged.set(record.id, record);
  }

  for (const profile of imported) {
    const next = toEnvironmentRecord(profile);
    const existing = merged.get(next.id);
    if (existing) {
      // 已存在，更新部分字段但保留用户设置的workspace路径
      merged.set(next.id, {
        ...existing,
        ...next,
        lastUsedAt: existing.lastUsedAt,
        preferredPythonPath: existing.preferredPythonPath,
        credentialRef: next.credentialRef ?? existing.credentialRef,
        hasSecret: next.hasSecret || existing.hasSecret,
        // 保留原有的defaultWorkspacePath，除非新配置明确指定了不同路径
        defaultWorkspacePath: next.defaultWorkspacePath || existing.defaultWorkspacePath,
      });
    } else {
      merged.set(next.id, next);
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.label.localeCompare(b.label));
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

// �����µĺ�������֤������¼����Ч��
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

// �����µĺ��������˳���Ч�Ļ�����¼
export function filterValidEnvironments(records: EnvironmentRecord[]): EnvironmentRecord[] {
  return records.filter(isValidEnvironmentRecord);
}

// �����µĺ���������ID���һ���
export function findEnvironmentById(
  records: EnvironmentRecord[],
  id: string,
): EnvironmentRecord | undefined {
  return records.find((item) => item.id === id);
}

// �����µĺ�����ɾ��ָ��ID�Ļ���
export function removeEnvironment(
  records: EnvironmentRecord[],
  envId: string,
): EnvironmentRecord[] {
  return records.filter((item) => item.id !== envId);
}

// �����µĺ�����������л���
export function clearAllEnvironments(): EnvironmentRecord[] {
  return [];
}

// �����µĺ�������ȡ���ʹ�õĻ���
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

// �����µĺ��������»�����Ϣ
export function updateEnvironment(
  records: EnvironmentRecord[],
  envId: string,
  updates: Partial<EnvironmentRecord>,
): EnvironmentRecord[] {
  return records.map((item) =>
    item.id === envId ? { ...item, ...updates } : item
  );
}

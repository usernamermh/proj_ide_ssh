import { readFileSync, existsSync } from "node:fs";
import { ImportedSshProfile } from "./types";

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSshConfigFile(path: string): ImportedSshProfile[] {
  const content = readFileSync(path, "utf8");
  const now = new Date().toISOString();
  const profiles: ImportedSshProfile[] = [];
  let current: ImportedSshProfile | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    if (/^host\s+/i.test(line)) {
      const hostAlias = stripQuotes(line.replace(/^host\s+/i, ""));
      current = {
        sourceConfigPath: path,
        hostAlias,
        hostName: "",
        importedAt: now,
      };
      profiles.push(current);
      continue;
    }

    if (!current) {
      continue;
    }

    const parts = line.split(/\s+/, 2);
    if (parts.length < 2) {
      continue;
    }

    const key = parts[0].toLowerCase();
    const value = stripQuotes(parts[1]);

    switch (key) {
      case "hostname":
        current.hostName = value;
        break;
      case "user":
        current.user = value;
        break;
      case "port":
        current.port = Number.parseInt(value, 10) || 22;
        break;
      case "proxyjump":
        current.proxyJump = value;
        break;
      case "identityfile":
        current.identityFile = value;
        break;
      case "startdir":
        current.startDir = value;
        break;
      case "password":
        current.importedPassword = value;
        break;
      default:
        break;
    }
  }

  return profiles.filter((profile) => profile.hostAlias && profile.hostName);
}

// 添加新功能：验证 SSH 配置文件的路径
export function validateSshConfigPath(path: string): { ok: boolean; message: string } {
  if (!path || typeof path !== "string") {
    return { ok: false, message: "SSH config path is required" };
  }
  if (!existsSync(path)) {
    return { ok: false, message: `SSH config file not found: ${path}` };
  }
  return { ok: true, message: "SSH config file is valid" };
}

// 添加新功能：从配置文件获取特定主机的信息
export function getHostFromSshConfig(path: string, hostAlias: string): ImportedSshProfile | null {
  const profiles = parseSshConfigFile(path);
  return profiles.find((p) => p.hostAlias === hostAlias) ?? null;
}

// 添加新功能：获取配置文件中所有主机别名列表
export function listHostAliases(path: string): string[] {
  const profiles = parseSshConfigFile(path);
  return profiles.map((p) => p.hostAlias);
}

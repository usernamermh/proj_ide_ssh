import { readFileSync } from "node:fs";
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

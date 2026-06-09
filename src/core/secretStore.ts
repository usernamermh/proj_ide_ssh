import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEFAULT_SECRET_PATH = join(process.cwd(), ".local", "secrets.json");

interface SecretIndex {
  version: 1;
  secrets: Record<string, string>;
}

function runPowerShell(script: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
      },
    },
  ).trim();
}

function protectSecret(plainText: string): string {
  if (!plainText) {
    return "";
  }
  return runPowerShell(
    [
      "$text = $env:CODEX_SECRET_TEXT",
      "$secure = ConvertTo-SecureString $text -AsPlainText -Force",
      "ConvertFrom-SecureString $secure",
    ].join("; "),
    { CODEX_SECRET_TEXT: plainText },
  );
}

function unprotectSecret(cipherText: string): string {
  if (!cipherText) {
    return "";
  }
  return runPowerShell(
    [
      "$secure = ConvertTo-SecureString $env:CODEX_SECRET_BLOB",
      "$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)",
      "[Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)",
    ].join("; "),
    { CODEX_SECRET_BLOB: cipherText },
  );
}

function loadSecretIndex(secretPath = DEFAULT_SECRET_PATH): SecretIndex {
  if (!existsSync(secretPath)) {
    return {
      version: 1,
      secrets: {},
    };
  }
  return JSON.parse(readFileSync(secretPath, "utf8")) as SecretIndex;
}

function saveSecretIndex(index: SecretIndex, secretPath = DEFAULT_SECRET_PATH): void {
  mkdirSync(dirname(secretPath), { recursive: true });
  writeFileSync(secretPath, JSON.stringify(index, null, 2), "utf8");
}

export function storeSecret(ref: string, plainText: string, secretPath = DEFAULT_SECRET_PATH): void {
  const index = loadSecretIndex(secretPath);
  index.secrets[ref] = protectSecret(plainText);
  saveSecretIndex(index, secretPath);
}

export function readSecret(ref: string, secretPath = DEFAULT_SECRET_PATH): string {
  const index = loadSecretIndex(secretPath);
  const cipherText = index.secrets[ref];
  if (!cipherText) {
    return "";
  }
  return unprotectSecret(cipherText);
}

export function hasSecret(ref: string, secretPath = DEFAULT_SECRET_PATH): boolean {
  const index = loadSecretIndex(secretPath);
  return Boolean(index.secrets[ref]);
}

// 添加新的函数：删除指定的密钥
export function deleteSecret(
  ref: string,
  secretPath = DEFAULT_SECRET_PATH,
): void {
  const index = loadSecretIndex(secretPath);
  delete index.secrets[ref];
  saveSecretIndex(index, secretPath);
}

// 添加新的函数：清除所有密钥
export function clearAllSecrets(secretPath = DEFAULT_SECRET_PATH): void {
  saveSecretIndex(
    {
      version: 1,
      secrets: {},
    },
    secretPath,
  );
}

// 添加新的函数：获取所有密钥引用
export function listSecretRefs(secretPath = DEFAULT_SECRET_PATH): string[] {
  const index = loadSecretIndex(secretPath);
  return Object.keys(index.secrets);
}

// 添加新的函数：检查密钥是否存在
export function hasSecrets(secretPath = DEFAULT_SECRET_PATH): boolean {
  const index = loadSecretIndex(secretPath);
  return Object.keys(index.secrets).length > 0;
}

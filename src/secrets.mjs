import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { readJsonSafe, writeJsonAtomic } from "./paths.mjs";

/**
 * Protect or unprotect a secret using Windows DPAPI (CurrentUser) via stdin so secrets never appear in argv.
 * Falls back cleanly on non-Windows or if PowerShell DPAPI is disabled.
 */
function dpapiProtect(plaintext) {
  const script = `
Add-Type -AssemblyName System.Security
$raw = [Console]::In.ReadToEnd()
$bytes = [System.Text.Encoding]::UTF8.GetBytes($raw)
$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($enc))
`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: plaintext,
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  }).trim();
}

function dpapiUnprotect(b64) {
  const script = `
Add-Type -AssemblyName System.Security
$b64 = [Console]::In.ReadToEnd().Trim()
$enc = [Convert]::FromBase64String($b64)
$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))
`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: b64,
    encoding: "utf8",
    timeout: 8000,
    windowsHide: true,
  });
}

/**
 * Save API credentials privately on the local machine (DPAPI on Windows when available, 0600 file otherwise).
 * @param {string} credentialsPath
 * @param {{ apiKey: string; baseUrl?: string }} creds
 * @param {{ useDpapi?: boolean }} [opts]
 */
export function saveApiCredentials(credentialsPath, creds, opts = {}) {
  const apiKey = String(creds?.apiKey || "").trim();
  if (!apiKey) throw new Error("API key cannot be empty.");
  const allowDpapi =
    opts.useDpapi ?? (process.platform === "win32" && process.env.CCBG_PLAIN_SECRETS !== "1");

  let secretRecord = { format: "file-0600-v1", apiKey };
  if (allowDpapi) {
    try {
      secretRecord = { format: "dpapi-v1", payload: dpapiProtect(apiKey) };
    } catch {
      secretRecord = { format: "file-0600-v1", apiKey };
    }
  }

  writeJsonAtomic(
    credentialsPath,
    {
      version: 1,
      updatedAt: new Date().toISOString(),
      baseUrl: creds.baseUrl || null,
      secret: secretRecord,
    },
    0o600,
  );
  return secretRecord.format;
}

/**
 * Read locally saved API credentials, decrypting DPAPI payload if used.
 * @param {string} credentialsPath
 * @returns {{ apiKey: string; baseUrl?: string | null; format: string } | null}
 */
export function loadApiCredentials(credentialsPath) {
  const envKey = process.env.OPENAI_API_KEY?.trim();
  const data = readJsonSafe(credentialsPath);
  if (!data?.secret) {
    return envKey ? { apiKey: envKey, baseUrl: null, format: "env" } : null;
  }

  const secret = data.secret;
  if (secret.format === "dpapi-v1" && secret.payload) {
    const apiKey = dpapiUnprotect(secret.payload).trim();
    return apiKey ? { apiKey, baseUrl: data.baseUrl || null, format: "dpapi-v1" } : null;
  }
  if (secret.apiKey) {
    return { apiKey: String(secret.apiKey).trim(), baseUrl: data.baseUrl || null, format: secret.format || "file-0600-v1" };
  }
  return envKey ? { apiKey: envKey, baseUrl: data.baseUrl || null, format: "env" } : null;
}

/**
 * Mask a secret for safe terminal display.
 * @param {string | null | undefined} value
 */
export function maskSecret(value) {
  const s = String(value || "").trim();
  if (!s) return "(unset)";
  if (s.length <= 10) return `${s.slice(0, 2)}***${s.slice(-2)}`;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

/**
 * Remove stored API credentials file if present.
 * @param {string} credentialsPath
 */
export function clearApiCredentials(credentialsPath) {
  if (fs.existsSync(credentialsPath)) fs.unlinkSync(credentialsPath);
}

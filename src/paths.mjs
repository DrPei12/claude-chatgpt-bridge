import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const EXAMPLE_CONFIG_PATH = path.join(PACKAGE_ROOT, "config.example.json");

/**
 * Resolve the isolated state directory for config, token cache, encrypted credentials, PID, and logs.
 * @param {string | undefined} customHome
 * @param {string} [userHome]
 */
export function resolveHomeDir(customHome, userHome = os.homedir()) {
  const chosen = customHome || process.env.CCBG_HOME;
  if (chosen && String(chosen).trim()) {
    return path.resolve(String(chosen).trim());
  }
  return path.join(userHome, ".local", "claude-chatgpt-bridge");
}

/**
 * Build all local file paths used by the bridge and supported client integrations.
 * @param {{ homeDir?: string; userHome?: string; localAppData?: string; appData?: string }} [opts]
 */
export function getBridgePaths(opts = {}) {
  const userHome = opts.userHome || os.homedir();
  const homeDir = resolveHomeDir(opts.homeDir, userHome);
  const localAppData =
    opts.localAppData ||
    process.env.LOCALAPPDATA ||
    (process.platform === "win32" ? path.join(userHome, "AppData", "Local") : path.join(userHome, ".local", "share"));
  const appData =
    opts.appData ||
    process.env.APPDATA ||
    (process.platform === "win32" ? path.join(userHome, "AppData", "Roaming") : path.join(userHome, ".config"));

  let claudeDesktopConfigLibDir = null;
  if (process.platform === "win32") {
    claudeDesktopConfigLibDir = path.join(localAppData, "Claude-3p", "configLibrary");
  } else if (process.platform === "darwin") {
    claudeDesktopConfigLibDir = path.join(userHome, "Library", "Application Support", "Claude-3p", "configLibrary");
  } else {
    claudeDesktopConfigLibDir = path.join(appData, "Claude-3p", "configLibrary");
  }

  return {
    homeDir,
    userHome,
    localAppData,
    appData,
    configPath: path.join(homeDir, "config.json"),
    tokenCachePath: path.join(homeDir, "token-cache.json"),
    credentialsPath: path.join(homeDir, "credentials.json"),
    logPath: path.join(homeDir, "bridge.log"),
    pidPath: path.join(homeDir, "bridge.pid"),
    codexAuthPath: path.join(userHome, ".codex", "auth.json"),
    ccSwitchDir: path.join(userHome, ".cc-switch"),
    ccSwitchDbPath: path.join(userHome, ".cc-switch", "cc-switch.db"),
    ccSwitchOAuthPath: path.join(userHome, ".cc-switch", "codex_oauth_auth.json"),
    claudeSettingsPath: path.join(userHome, ".claude", "settings.json"),
    claudeDesktopConfigLibDir,
  };
}

/**
 * Safely parse JSON from disk, returning null on missing or malformed files.
 * @param {string} filePath
 */
export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Atomically write JSON to disk with restrictive permissions.
 * @param {string} filePath
 * @param {unknown} data
 * @param {number} [mode]
 */
export function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

/**
 * Create a single backup copy if target exists and no .ccbg.bak backup exists yet.
 * @param {string} filePath
 * @returns {string | null}
 */
export function backupFileOnce(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const bakPath = `${filePath}.ccbg.bak`;
  if (!fs.existsSync(bakPath)) {
    fs.copyFileSync(filePath, bakPath);
  }
  return bakPath;
}

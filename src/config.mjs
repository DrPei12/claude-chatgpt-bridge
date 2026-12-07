import crypto from "node:crypto";
import fs from "node:fs";
import { EXAMPLE_CONFIG_PATH, getBridgePaths, readJsonSafe, writeJsonAtomic } from "./paths.mjs";

export function loadDefaultConfig() {
  const example = readJsonSafe(EXAMPLE_CONFIG_PATH);
  if (!example) {
    throw new Error(`Missing default config template at ${EXAMPLE_CONFIG_PATH}`);
  }
  return example;
}

/**
 * Load bridge configuration merged over defaults from config.example.json.
 * @param {string} [configPath]
 * @param {string} [homeDir]
 */
export function loadConfig(configPath, homeDir) {
  const defaults = loadDefaultConfig();
  const paths = getBridgePaths({ homeDir });
  const targetPath = configPath || paths.configPath;
  const userCfg = readJsonSafe(targetPath) || {};
  return {
    ...defaults,
    ...userCfg,
    modelRoutes: {
      ...(defaults.modelRoutes || {}),
      ...(userCfg.modelRoutes || {}),
    },
  };
}

/**
 * Ensure <homeDir>/config.json exists, generating a unique local bridgeToken on first initialization.
 * @param {string} [homeDir]
 * @param {Record<string, unknown>} [overrides]
 */
export function ensureConfig(homeDir, overrides = {}) {
  const paths = getBridgePaths({ homeDir });
  const existing = readJsonSafe(paths.configPath);
  const base = loadConfig(paths.configPath, homeDir);
  if (!existing && !overrides.bridgeToken) {
    base.bridgeToken = `ccbg_${crypto.randomBytes(16).toString("hex")}`;
  }
  const merged = {
    ...base,
    ...overrides,
    modelRoutes: {
      ...(base.modelRoutes || {}),
      ...(overrides.modelRoutes || {}),
    },
  };
  if (!fs.existsSync(paths.configPath) || Object.keys(overrides).length > 0) {
    writeJsonAtomic(paths.configPath, merged, 0o600);
  }
  return { config: merged, paths };
}

/**
 * Persist updated configuration fields atomically.
 * @param {string} homeDir
 * @param {Record<string, unknown>} patch
 */
export function updateConfig(homeDir, patch) {
  return ensureConfig(homeDir, patch).config;
}

import fs from "node:fs";
import path from "node:path";
import { backupFileOnce, getBridgePaths, readJsonSafe, writeJsonAtomic } from "./paths.mjs";

const PROVIDER_ID = "ccbg-chatgpt-native-bridge";

/**
 * Apply bridge configuration directly to Claude Code (~/.claude/settings.json).
 */
export function applyClaudeCodeConfig(cfg, paths, opts = {}) {
  backupFileOnce(paths.claudeSettingsPath);
  const existing = readJsonSafe(paths.claudeSettingsPath) || {};
  const baseUrl = `http://${cfg.host}:${cfg.port}`;
  const defaultModel = opts.defaultModel || "claude-opus-5";
  const nextEnv = {
    ...(existing.env || {}),
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: cfg.bridgeToken,
    ANTHROPIC_MODEL: defaultModel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: defaultModel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: opts.sonnetModel || "claude-sonnet-5",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: opts.haikuModel || "claude-haiku-4-5",
  };
  const compactPct = opts.autoCompactPctOverride ?? cfg.autoCompactPctOverride;
  if (compactPct && String(compactPct) !== "100" && String(compactPct) !== "off") {
    nextEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(compactPct);
  }

  const nextSettings = {
    ...existing,
    env: nextEnv,
  };
  writeJsonAtomic(paths.claudeSettingsPath, nextSettings, 0o600);
  return {
    path: paths.claudeSettingsPath,
    baseUrl,
    defaultModel,
    autoCompactPctOverride: nextEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || null,
  };
}

/**
 * Build CC Switch provider payloads matching its SQLite providers schema.
 */
export function buildCCSwitchProviderEntries(cfg) {
  const baseUrl = `http://${cfg.host}:${cfg.port}`;
  const routes = cfg.modelRoutes || {};
  const compactPct = cfg.autoCompactPctOverride && String(cfg.autoCompactPctOverride) !== "off"
    ? String(cfg.autoCompactPctOverride)
    : undefined;

  const desktopEnv = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: cfg.bridgeToken,
    ...(compactPct ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: compactPct } : {}),
  };

  const cliEnv = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: cfg.bridgeToken,
    ANTHROPIC_MODEL: "claude-opus-5",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
    ...(compactPct ? { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: compactPct } : {}),
  };

  const desktopModelRoutes = {};
  for (const alias of ["claude-fable-5", "claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5"]) {
    if (routes[alias]) {
      desktopModelRoutes[alias] = {
        model: routes[alias],
        labelOverride: routes[alias],
      };
    }
  }

  const websiteUrl = cfg.authMode === "openai_api" ? "https://platform.openai.com" : "https://chatgpt.com";
  const modeLabel = cfg.authMode === "openai_api" ? "OpenAI Responses API" : "ChatGPT Codex OAuth";
  const notes = `Local Anthropic-to-${modeLabel} bridge (claude-chatgpt-bridge) with real usage reporting, count_tokens, SSE ping keep-alive, and native Claude Code compaction.`;

  return {
    providerId: PROVIDER_ID,
    name: "ChatGPT (Native Bridge)",
    websiteUrl,
    notes,
    desktopSettings: JSON.stringify({ env: desktopEnv }),
    desktopMeta: JSON.stringify({
      claudeDesktopMode: "proxy",
      claudeDesktopModelRoutes: desktopModelRoutes,
      apiFormat: "anthropic",
    }),
    cliSettings: JSON.stringify({ env: cliEnv }),
    cliMeta: JSON.stringify({ apiFormat: "anthropic" }),
  };
}

/**
 * Register (and optionally activate) the bridge in CC Switch (~/.cc-switch/cc-switch.db).
 */
export async function registerCCSwitch(cfg, paths, { activate = true, tuneProxyTimeouts = true } = {}) {
  if (!fs.existsSync(paths.ccSwitchDbPath)) {
    return { found: false, registered: false, dbPath: paths.ccSwitchDbPath };
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (err) {
    return {
      found: true,
      registered: false,
      dbPath: paths.ccSwitchDbPath,
      error: `node:sqlite is unavailable in this Node.js runtime (${err.message}). Upgrade to Node >= 24 or set NODE_OPTIONS=--experimental-sqlite.`,
    };
  }

  const entries = buildCCSwitchProviderEntries(cfg);
  const nowMs = Date.now();
  const db = new DatabaseSync(paths.ccSwitchDbPath);
  db.exec("PRAGMA busy_timeout = 5000;");

  try {
    db.exec("BEGIN");
    const upsert = db.prepare(`
      INSERT INTO providers (
        id, app_type, name, settings_config, website_url, category, created_at, sort_index,
        notes, icon, icon_color, meta, is_current, in_failover_queue, cost_multiplier,
        limit_daily_usd, limit_monthly_usd, provider_type
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, NULL,
        ?, NULL, NULL, ?, COALESCE((SELECT is_current FROM providers WHERE id=? AND app_type=?), 0),
        0, '1.0', NULL, NULL, NULL
      )
      ON CONFLICT(id, app_type) DO UPDATE SET
        name=excluded.name,
        settings_config=excluded.settings_config,
        website_url=excluded.website_url,
        notes=excluded.notes,
        meta=excluded.meta
    `);

    upsert.run(
      entries.providerId,
      "claude-desktop",
      entries.name,
      entries.desktopSettings,
      entries.websiteUrl,
      "third_party",
      nowMs,
      entries.notes,
      entries.desktopMeta,
      entries.providerId,
      "claude-desktop",
    );

    upsert.run(
      entries.providerId,
      "claude",
      entries.name,
      entries.cliSettings,
      entries.websiteUrl,
      "third_party",
      nowMs,
      entries.notes,
      entries.cliMeta,
      entries.providerId,
      "claude",
    );

    if (activate) {
      db.prepare("UPDATE providers SET is_current = 0 WHERE app_type IN ('claude', 'claude-desktop')").run();
      db.prepare("UPDATE providers SET is_current = 1 WHERE id = ? AND app_type IN ('claude', 'claude-desktop')").run(
        entries.providerId,
      );
    }

    if (tuneProxyTimeouts) {
      const hasProxyConfig = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='proxy_config'")
        .get();
      if (hasProxyConfig) {
        db.prepare(`
          UPDATE proxy_config
          SET streaming_first_byte_timeout = MAX(COALESCE(streaming_first_byte_timeout, 0), 180),
              streaming_idle_timeout = MAX(COALESCE(streaming_idle_timeout, 0), 300),
              max_retries = MIN(COALESCE(max_retries, 1), 1)
          WHERE app_type = 'claude'
        `).run();
      }
    }

    db.exec("COMMIT");
    const rows = db
      .prepare("SELECT id, app_type, name, is_current FROM providers WHERE id = ?")
      .all(entries.providerId);
    return {
      found: true,
      registered: true,
      activated: Boolean(activate),
      dbPath: paths.ccSwitchDbPath,
      rows,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    return {
      found: true,
      registered: false,
      dbPath: paths.ccSwitchDbPath,
      error: err.message,
    };
  } finally {
    db.close();
  }
}

/**
 * Inspect or configure Claude Desktop (3p Gateway configLibrary).
 * When CC Switch proxy is already wired to 127.0.0.1:15721 and CC Switch was activated, keeps CC Switch proxy
 * intact so switching providers inside CC Switch GUI keeps working cleanly.
 */
export function applyClaudeDesktop3pConfig(cfg, paths, { forceDirect = false, ccSwitchActivated = false } = {}) {
  const dir = paths.claudeDesktopConfigLibDir;
  if (!dir || !fs.existsSync(dir)) {
    return { found: false, applied: false, dir };
  }
  const metaPath = path.join(dir, "_meta.json");
  const meta = readJsonSafe(metaPath);
  const appliedId = meta?.appliedId;
  if (!appliedId) {
    return { found: false, applied: false, dir };
  }
  const profilePath = path.join(dir, `${appliedId}.json`);
  const profile = readJsonSafe(profilePath);
  if (!profile) {
    return { found: false, applied: false, dir, profilePath };
  }

  const currentGateway = String(profile.inferenceGatewayBaseUrl || "");
  const isCCSwitchProxy = /^https?:\/\/(127\.0\.0\.1|localhost):15721(\/|$)/i.test(currentGateway);
  if (isCCSwitchProxy && ccSwitchActivated && !forceDirect) {
    return {
      found: true,
      applied: true,
      mode: "cc-switch-proxy",
      profilePath,
      gatewayUrl: currentGateway,
    };
  }

  backupFileOnce(profilePath);
  const routes = cfg.modelRoutes || {};
  const inferenceModels = [
    { name: "claude-sonnet-5", labelOverride: routes["claude-sonnet-5"] || "gpt-6.1-terra" },
    { name: "claude-opus-5", labelOverride: routes["claude-opus-5"] || "gpt-6.2-sol" },
    { name: "claude-fable-5", labelOverride: routes["claude-fable-5"] || "gpt-6.2-astra" },
    { name: "claude-haiku-5-5", labelOverride: routes["claude-haiku-4-5"] || "gpt-6-luna" },
  ];

  const nextProfile = {
    ...profile,
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: `http://${cfg.host}:${cfg.port}`,
    inferenceGatewayAuthScheme: "bearer",
    inferenceModels,
  };
  if (!nextProfile.inferenceGatewayApiKey) {
    nextProfile.inferenceGatewayApiKey = cfg.bridgeToken;
  }

  writeJsonAtomic(profilePath, nextProfile, 0o600);
  return {
    found: true,
    applied: true,
    mode: "direct-bridge",
    profilePath,
    gatewayUrl: nextProfile.inferenceGatewayBaseUrl,
  };
}

/**
 * Inspect current client & CC Switch status without mutating anything (used by `ccbg doctor` / `ccbg status`).
 */
export async function inspectClientIntegrations(cfg, opts = {}) {
  const paths = getBridgePaths(opts);
  const claudeSettings = readJsonSafe(paths.claudeSettingsPath);
  const claudeBase = claudeSettings?.env?.ANTHROPIC_BASE_URL || null;
  const expectedBase = `http://${cfg.host}:${cfg.port}`;

  let ccSwitch = { found: fs.existsSync(paths.ccSwitchDbPath), dbPath: paths.ccSwitchDbPath, providers: [] };
  if (ccSwitch.found) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(paths.ccSwitchDbPath, { readOnly: true });
      ccSwitch.providers = db
        .prepare("SELECT id, app_type, name, is_current FROM providers WHERE id = ? OR (is_current = 1 AND app_type IN ('claude', 'claude-desktop'))")
        .all(PROVIDER_ID);
      db.close();
    } catch (err) {
      ccSwitch.error = err.message;
    }
  }

  let claudeDesktop = { found: false, dir: paths.claudeDesktopConfigLibDir };
  if (paths.claudeDesktopConfigLibDir && fs.existsSync(path.join(paths.claudeDesktopConfigLibDir, "_meta.json"))) {
    const meta = readJsonSafe(path.join(paths.claudeDesktopConfigLibDir, "_meta.json"));
    const profilePath = meta?.appliedId ? path.join(paths.claudeDesktopConfigLibDir, `${meta.appliedId}.json`) : null;
    const profile = profilePath ? readJsonSafe(profilePath) : null;
    if (profile) {
      claudeDesktop = {
        found: true,
        profilePath,
        gatewayUrl: profile.inferenceGatewayBaseUrl || null,
        provider: profile.inferenceProvider || null,
      };
    }
  }

  return {
    claudeCode: {
      path: paths.claudeSettingsPath,
      exists: Boolean(claudeSettings),
      baseUrl: claudeBase,
      pointsToBridge: Boolean(claudeBase && claudeBase.replace(/\/$/, "") === expectedBase),
      autoCompactPct: claudeSettings?.env?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE || null,
    },
    ccSwitch,
    claudeDesktop,
  };
}

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runBrowserOAuthLogin } from "../src/auth.mjs";
import {
  applyClaudeCodeConfig,
  applyClaudeDesktop3pConfig,
  inspectClientIntegrations,
  registerCCSwitch,
} from "../src/clients.mjs";
import { ensureConfig } from "../src/config.mjs";
import { installAutostart, removeAutostart } from "../src/daemon.mjs";
import { getBridgePaths, writeJsonAtomic } from "../src/paths.mjs";
import { loadApiCredentials, maskSecret, saveApiCredentials } from "../src/secrets.mjs";

function makeJwt(accountId, email) {
  const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      email,
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, email },
    }),
  ).toString("base64url");
  return `${h}.${p}.sig`;
}

test("PKCE browser OAuth flow exchanges code and persists token-cache.json", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccbg-oauth-test-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const tokenServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    assert.equal(params.get("grant_type"), "authorization_code");
    assert.equal(params.get("code"), "auth_code_999");
    assert.ok(params.get("code_verifier"));

    const at = makeJwt("acct_oauth_1", "user@example.com");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: at,
        refresh_token: "rt_new_123",
        id_token: at,
        expires_in: 3600,
      }),
    );
  });
  await new Promise((resolve) => tokenServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => tokenServer.close(resolve)));

  const tokenUrl = `http://127.0.0.1:${tokenServer.address().port}/oauth/token`;
  const saved = await runBrowserOAuthLogin({
    homeDir,
    port: 0,
    openBrowser: false,
    tokenUrl,
    onAuthUrl: async (authUrl, redirectUri) => {
      const parsed = new URL(authUrl);
      assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
      const state = parsed.searchParams.get("state");
      const cbRes = await fetch(`${redirectUri}?code=auth_code_999&state=${encodeURIComponent(state)}`);
      assert.equal(cbRes.status, 200);
    },
  });

  assert.equal(saved.account_id, "acct_oauth_1");
  assert.equal(saved.email, "user@example.com");
  const disk = JSON.parse(fs.readFileSync(path.join(homeDir, "token-cache.json"), "utf8"));
  assert.equal(disk.refresh_token, "rt_new_123");
});

test("saveApiCredentials protects API key locally and masks display", async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccbg-sec-test-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const credPath = path.join(homeDir, "credentials.json");

  const fmt = saveApiCredentials(credPath, { apiKey: "sk-proj-secret-abcdef1234", baseUrl: "https://api.openai.com/v1" });
  const loaded = loadApiCredentials(credPath);
  assert.equal(loaded.apiKey, "sk-proj-secret-abcdef1234");
  assert.equal(loaded.format, fmt);
  if (process.platform === "win32") {
    assert.equal(fmt, "dpapi-v1");
    assert.equal(fs.readFileSync(credPath, "utf8").includes("sk-proj-secret"), false);
  }
  assert.equal(maskSecret("sk-proj-secret-abcdef1234"), "sk-pro...1234");
});

test("client configurators update Claude Code, CC Switch DB, Claude Desktop 3p, and autostart safely", async (t) => {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccbg-clients-test-"));
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));

  const paths = getBridgePaths({
    userHome,
    homeDir: path.join(userHome, ".local", "claude-chatgpt-bridge"),
    localAppData: path.join(userHome, "AppData", "Local"),
    appData: path.join(userHome, "AppData", "Roaming"),
  });
  const { config: cfg } = ensureConfig(paths.homeDir, { port: 15999, autoCompactPctOverride: "55" });

  // Seed Claude Code settings
  writeJsonAtomic(paths.claudeSettingsPath, { theme: "dark", env: { EXISTING_FLAG: "1" } });
  const codeRes = applyClaudeCodeConfig(cfg, paths);
  assert.equal(codeRes.baseUrl, "http://127.0.0.1:15999");
  assert.equal(fs.existsSync(`${paths.claudeSettingsPath}.ccbg.bak`), true);
  const updatedCode = JSON.parse(fs.readFileSync(paths.claudeSettingsPath, "utf8"));
  assert.equal(updatedCode.theme, "dark");
  assert.equal(updatedCode.env.EXISTING_FLAG, "1");
  assert.equal(updatedCode.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, "55");

  // Seed Claude Desktop 3p configLibrary
  const profileId = "00000000-0000-4000-8000-000000157210";
  writeJsonAtomic(path.join(paths.claudeDesktopConfigLibDir, "_meta.json"), { appliedId: profileId });
  writeJsonAtomic(path.join(paths.claudeDesktopConfigLibDir, `${profileId}.json`), {
    inferenceProvider: "gateway",
    inferenceGatewayBaseUrl: "http://127.0.0.1:15721/claude-desktop",
    inferenceGatewayApiKey: "__sealed__:v1:abc",
  });

  // Seed isolated CC Switch SQLite DB if node:sqlite is available
  let sqliteAvailable = true;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    fs.mkdirSync(path.dirname(paths.ccSwitchDbPath), { recursive: true });
    const db = new DatabaseSync(paths.ccSwitchDbPath);
    db.exec(`
      CREATE TABLE providers (
        id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL,
        settings_config TEXT NOT NULL, website_url TEXT, category TEXT,
        created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT,
        icon_color TEXT, meta TEXT DEFAULT '{}', is_current BOOLEAN NOT NULL DEFAULT 0,
        in_failover_queue BOOLEAN NOT NULL DEFAULT 0, cost_multiplier TEXT NOT NULL DEFAULT '1.0',
        limit_daily_usd TEXT, limit_monthly_usd TEXT, provider_type TEXT,
        PRIMARY KEY (id, app_type)
      );
      CREATE TABLE proxy_config (
        app_type TEXT PRIMARY KEY, streaming_first_byte_timeout INTEGER,
        streaming_idle_timeout INTEGER, max_retries INTEGER
      );
      INSERT INTO providers (id, app_type, name, settings_config, is_current)
      VALUES ('old-p', 'claude', 'Old', '{}', 1), ('old-d', 'claude-desktop', 'OldD', '{}', 1);
      INSERT INTO proxy_config (app_type, streaming_first_byte_timeout, streaming_idle_timeout, max_retries)
      VALUES ('claude', 60, 120, 3);
    `);
    db.close();
  } catch {
    sqliteAvailable = false;
  }

  let ccSwitchActivated = false;
  if (sqliteAvailable) {
    const ccsRes = await registerCCSwitch(cfg, paths, { activate: true });
    assert.equal(ccsRes.registered, true);
    assert.equal(ccsRes.activated, true);
    ccSwitchActivated = true;
    assert.equal(ccsRes.rows.every((r) => r.is_current === 1), true);
  }

  // Keeping CC Switch proxy if activated
  const desktopProxyRes = applyClaudeDesktop3pConfig(cfg, paths, { ccSwitchActivated: true, forceDirect: false });
  if (sqliteAvailable) {
    assert.equal(desktopProxyRes.mode, "cc-switch-proxy");
  }

  // Force direct Gateway
  const desktopDirectRes = applyClaudeDesktop3pConfig(cfg, paths, { forceDirect: true });
  assert.equal(desktopDirectRes.mode, "direct-bridge");
  assert.equal(desktopDirectRes.gatewayUrl, "http://127.0.0.1:15999");
  const writtenDesktop = JSON.parse(fs.readFileSync(desktopDirectRes.profilePath, "utf8"));
  assert.equal(writtenDesktop.inferenceGatewayApiKey, "__sealed__:v1:abc");

  const inspected = await inspectClientIntegrations(cfg, {
    userHome,
    homeDir: paths.homeDir,
    localAppData: paths.localAppData,
    appData: paths.appData,
  });
  assert.equal(inspected.claudeCode.pointsToBridge, true);
  assert.equal(inspected.claudeDesktop.gatewayUrl, "http://127.0.0.1:15999");

  const autoRes = installAutostart({ userHome, homeDir: paths.homeDir, appData: paths.appData });
  assert.equal(fs.existsSync(autoRes.path), true);
  const rmRes = removeAutostart({ userHome, homeDir: paths.homeDir, appData: paths.appData });
  assert.equal(rmRes.removed, true);
});

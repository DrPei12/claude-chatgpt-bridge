#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  ChatGPTOAuthManager,
  detectProxyUrl,
  runBrowserOAuthLogin,
} from "../src/auth.mjs";
import {
  applyClaudeCodeConfig,
  applyClaudeDesktop3pConfig,
  inspectClientIntegrations,
  registerCCSwitch,
} from "../src/clients.mjs";
import { ensureConfig, loadConfig, updateConfig } from "../src/config.mjs";
import {
  installAutostart,
  queryHealth,
  removeAutostart,
  startDaemon,
  stopDaemon,
} from "../src/daemon.mjs";
import { getBridgePaths, PACKAGE_ROOT, readJsonSafe } from "../src/paths.mjs";
import { loadApiCredentials, maskSecret, saveApiCredentials } from "../src/secrets.mjs";

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 15)) {
    console.error(
      `[ccbg] Node.js >= 22.15.0 is required (found v${process.versions.node}) for native zstd and env proxy support.`,
    );
    process.exit(1);
  }
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") flags.help = true;
    else if (arg === "-v" || arg === "--version") flags.version = true;
    else if (arg === "--home" && argv[i + 1]) flags.home = argv[++i];
    else if (arg === "--port" && argv[i + 1]) flags.port = Number(argv[++i]);
    else if (arg === "--base-url" && argv[i + 1]) flags.baseUrl = argv[++i];
    else if (arg === "--compact-pct" && argv[i + 1]) flags.compactPct = argv[++i];
    else if (arg === "--non-interactive") flags.nonInteractive = true;
    else if (arg === "--activate") flags.activate = true;
    else if (arg === "--no-activate") flags.activate = false;
    else if (arg === "--force-direct") flags.forceDirect = true;
    else if (arg === "--force-login") flags.forceLogin = true;
    else if (arg === "--model" && argv[i + 1]) flags.model = argv[++i];
    else if (arg === "--api-key" && argv[i + 1]) flags.apiKey = argv[++i];
    else if (arg === "--remove") flags.remove = true;
    else if (arg === "--claude-code") flags.claudeCode = true;
    else if (arg === "--claude-desktop") flags.claudeDesktop = true;
    else if (arg === "--cc-switch") flags.ccSwitch = true;
    else if (arg.startsWith("--")) flags[arg.slice(2)] = true;
    else positional.push(arg);
  }
  return { command: positional[0] || "setup", positional, flags };
}

function printHelp() {
  console.log(`claude-chatgpt-bridge (ccbg) — One-command Anthropic <-> ChatGPT/OpenAI Responses Bridge

Usage:
  npx claude-chatgpt-bridge              Interactive setup wizard (recommended)
  ccbg [command] [options]

Commands:
  setup               Interactive setup: choose Subscription OAuth or API Key, apply clients, start daemon
  login               Sign in with ChatGPT Subscription via browser OAuth (localhost:1455)
  api-key             Configure OpenAI / compatible Responses API Key securely
  start               Start background bridge daemon
  stop                Stop background bridge daemon
  restart             Restart background bridge daemon
  status              Show running bridge health, active mode, and client wiring
  apply               Apply current bridge config to Claude Code, CC Switch, and Claude Desktop (3p)
  register-ccswitch   Register/update ChatGPT (Native Bridge) in CC Switch database
  doctor              Verify Node runtime, proxy, credentials, daemon health, and count_tokens endpoint
  autostart           Install (or --remove) OS logon autostart for the bridge daemon

Options:
  --home <dir>        Override state directory (default: ~/.local/claude-chatgpt-bridge or $CCBG_HOME)
  --port <num>        Override local bridge port (default: 15729)
  --activate          Set ChatGPT (Native Bridge) as active provider in CC Switch
  --no-activate       Register in CC Switch without switching current provider
  --force-direct      Point Claude Desktop (3p) directly to bridge even when CC Switch proxy is configured
  --non-interactive   Skip interactive prompts (requires existing credentials)
  -h, --help          Show help
  -v, --version       Show version
`);
}

async function promptSecret(promptText) {
  if (!input.isTTY) {
    const rl = readline.createInterface({ input, output });
    try {
      return (await rl.question(promptText)).trim();
    } finally {
      rl.close();
    }
  }

  output.write(promptText);
  return await new Promise((resolve, reject) => {
    const chars = [];
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();

    const cleanup = () => {
      input.removeListener("data", onData);
      try {
        input.setRawMode(Boolean(wasRaw));
      } catch {}
      input.pause();
    };

    const onData = (buf) => {
      const s = buf.toString("utf8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          output.write("\n");
          cleanup();
          resolve(chars.join("").trim());
          return;
        }
        if (ch === "\u0003") {
          output.write("\n");
          cleanup();
          reject(new Error("Cancelled by user."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (chars.length > 0) {
            chars.pop();
            output.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          chars.push(ch);
          output.write("*");
        }
      }
    };
    input.on("data", onData);
  });
}

async function askYesNo(rl, question, defaultYes = true) {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const ans = (await rl.question(`${question} ${hint} `)).trim().toLowerCase();
  if (!ans) return defaultYes;
  return ans === "y" || ans === "yes";
}

async function runOAuthFlow(homeDir) {
  const paths = getBridgePaths({ homeDir });
  const manager = new ChatGPTOAuthManager({ homeDir });
  console.log("\nOpening your browser for OpenAI / ChatGPT authorization...");
  const saved = await runBrowserOAuthLogin({
    homeDir,
    manager,
    openBrowser: true,
    onAuthUrl: (authUrl, redirectUri) => {
      console.log(`Callback listener: ${redirectUri}`);
      console.log(`If your browser does not open automatically, open this URL:\n  ${authUrl}\n`);
    },
  });
  updateConfig(homeDir, { authMode: "chatgpt_oauth" });
  console.log(
    `[ok] Authorized ChatGPT account (${saved.email || saved.account_id}) -> saved privately to ${paths.tokenCachePath}`,
  );
  return saved;
}

async function runApiKeyFlow(homeDir, flags, rl) {
  const paths = getBridgePaths({ homeDir });
  const cfg = loadConfig(paths.configPath, homeDir);
  const existing = loadApiCredentials(paths.credentialsPath);
  if (existing?.apiKey) {
    console.log(`Current saved API key: ${maskSecret(existing.apiKey)} (${existing.format})`);
  }

  let apiKey = flags.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    apiKey = await promptSecret("Enter OpenAI / compatible API key (input masked): ");
  }
  if (!apiKey) {
    throw new Error("No API key provided.");
  }

  let baseUrl = flags.baseUrl || existing?.baseUrl || cfg.apiUpstreamBaseUrl || "https://api.openai.com/v1";
  if (rl && !flags.baseUrl) {
    const custom = (await rl.question(`Responses API base URL [${baseUrl}]: `)).trim();
    if (custom) baseUrl = custom;
  }

  const format = saveApiCredentials(paths.credentialsPath, { apiKey, baseUrl });
  let defaultModel = flags.model || (cfg.authMode === "openai_api" ? cfg.defaultModel : "gpt-5.4");
  let fastModel = "gpt-5.4-mini";
  if (rl && !flags.model) {
    const chosen = (await rl.question(`Default GPT model for Opus/Fable/Sonnet [${defaultModel}]: `)).trim();
    if (chosen) defaultModel = chosen;
  }
  updateConfig(homeDir, {
    authMode: "openai_api",
    apiUpstreamBaseUrl: baseUrl,
    defaultModel,
    modelRoutes: {
      ...cfg.modelRoutes,
      "claude-opus-5": defaultModel,
      "claude-fable-5": defaultModel,
      "claude-sonnet-5": defaultModel,
      "claude-haiku-4-5": fastModel,
      "claude-opus-4-8": defaultModel,
      "claude-opus-4-6": defaultModel,
      "claude-sonnet-4-6": defaultModel,
      "claude-sonnet-4-5": defaultModel,
    },
  });
  console.log(`[ok] Saved API key (${maskSecret(apiKey)}, ${format}) -> ${paths.credentialsPath}`);
  console.log(`[ok] Upstream Responses endpoint: ${baseUrl.replace(/\/$/, "")}/responses (defaultModel=${defaultModel})`);
}

async function verifyLocalBridge(cfg) {
  const health = await queryHealth(cfg);
  if (!health?.ok) {
    return { ok: false, error: "Bridge /health is unreachable." };
  }
  try {
    const res = await fetch(`http://${cfg.host}:${cfg.port}/v1/messages/count_tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfg.bridgeToken,
      },
      body: JSON.stringify({
        model: "claude-opus-5",
        messages: [{ role: "user", content: "hello" }],
      }),
      signal: AbortSignal.timeout(3000),
    });
    const json = await res.json();
    return {
      ok: res.ok && typeof json.input_tokens === "number",
      health,
      countTokens: json,
    };
  } catch (err) {
    return { ok: false, health, error: err.message };
  }
}

async function runSetupWizard(homeDir, flags) {
  const overrides = {};
  if (flags.port) overrides.port = flags.port;
  if (flags.compactPct) overrides.autoCompactPctOverride = String(flags.compactPct);
  const { config: initialCfg, paths } = ensureConfig(homeDir, overrides);

  const rl = flags.nonInteractive ? null : readline.createInterface({ input, output });
  try {
    console.log("============================================================");
    console.log("  claude-chatgpt-bridge — One-Command Setup");
    console.log("============================================================");
    console.log(`State directory: ${paths.homeDir}`);
    const detectedProxy = detectProxyUrl(initialCfg.proxyUrl);
    console.log(`Detected proxy : ${detectedProxy || "direct (none)"}\n`);

    // Step 1: Choose Auth Mode
    let chosenMode = initialCfg.authMode || "chatgpt_oauth";
    if (rl) {
      console.log("Select upstream GPT access mode:");
      console.log("  [1] ChatGPT Subscription (Browser OAuth — uses your Plus/Pro Codex quota)");
      console.log("  [2] OpenAI / Compatible API Key (standard /v1/responses API)");
      const defaultChoice = chosenMode === "openai_api" ? "2" : "1";
      const pick = (await rl.question(`Choice [${defaultChoice}]: `)).trim();
      chosenMode = pick === "2" ? "openai_api" : "chatgpt_oauth";
    }

    if (chosenMode === "chatgpt_oauth") {
      const oauth = new ChatGPTOAuthManager({ homeDir });
      const candidates = oauth.loadCandidates();
      if (candidates.length > 0 && !flags.forceLogin) {
        const best = candidates[0];
        console.log(
          `\nFound existing ChatGPT OAuth credentials (source=${best.source}, account=${best.email || best.account_id || "present"}).`,
        );
        const reuse = rl ? await askYesNo(rl, "Reuse existing ChatGPT subscription credentials?", true) : true;
        if (reuse) {
          updateConfig(homeDir, { authMode: "chatgpt_oauth" });
        } else {
          await runOAuthFlow(homeDir);
        }
      } else if (flags.nonInteractive) {
        throw new Error("No existing OAuth credentials found for --non-interactive mode.");
      } else {
        await runOAuthFlow(homeDir);
      }
    } else {
      await runApiKeyFlow(homeDir, flags, rl);
    }

    // Step 2: Auto-compact threshold
    let cfg = loadConfig(paths.configPath, homeDir);
    if (rl && !flags.compactPct) {
      const currentPct = cfg.autoCompactPctOverride || "55";
      const pctAns = (
        await rl.question(
          `\nClaude Code auto-compact threshold % [${currentPct}] (recommended 50-55 for 1M context, or 'off'): `,
        )
      ).trim();
      if (pctAns) {
        cfg = updateConfig(homeDir, { autoCompactPctOverride: pctAns });
      }
    }

    // Step 3: Client activation & CC Switch registration
    const clients = await inspectClientIntegrations(cfg, { homeDir });
    const applyCode = rl
      ? await askYesNo(rl, "\nApply immediately to Claude Code (~/.claude/settings.json)?", true)
      : true;

    let registerCCS = false;
    let activateCCS = false;
    if (clients.ccSwitch.found) {
      registerCCS = rl
        ? await askYesNo(rl, `Register 'ChatGPT (Native Bridge)' in CC Switch (${clients.ccSwitch.dbPath})?`, true)
        : true;
      if (registerCCS) {
        activateCCS =
          flags.activate !== undefined
            ? flags.activate
            : rl
              ? await askYesNo(rl, "Activate it immediately inside CC Switch too?", true)
              : true;
      }
    }

    let applyDesktop = false;
    if (clients.claudeDesktop.found) {
      applyDesktop = rl
        ? await askYesNo(rl, "Configure Claude Desktop (3p) Gateway integration?", true)
        : true;
    }

    // Step 4: Start or restart daemon
    const existingHealth = await queryHealth(cfg);
    if (existingHealth?.ok) {
      console.log("\nRestarting running bridge daemon to pick up new settings...");
      stopDaemon({ homeDir });
      await new Promise((r) => setTimeout(r, 300));
    } else {
      console.log("\nStarting local bridge daemon...");
    }
    const daemon = await startDaemon({ homeDir });
    console.log(`[ok] Bridge healthy at http://${cfg.host}:${cfg.port} (pid=${daemon.pid || "active"})`);

    if (applyCode) {
      const resCode = applyClaudeCodeConfig(cfg, paths);
      console.log(`[ok] Claude Code updated: ${resCode.path} -> ${resCode.baseUrl} (compact=${resCode.autoCompactPctOverride || "default"})`);
    }

    let ccSwitchActivated = false;
    if (registerCCS) {
      const resCCS = await registerCCSwitch(cfg, paths, { activate: activateCCS });
      if (resCCS.registered) {
        ccSwitchActivated = Boolean(resCCS.activated);
        console.log(`[ok] CC Switch registered: ${resCCS.rows.map((r) => `${r.app_type}(cur=${r.is_current})`).join(", ")}`);
      } else if (resCCS.error) {
        console.warn(`[warn] CC Switch registration skipped: ${resCCS.error}`);
      }
    }

    if (applyDesktop) {
      const resDesktop = applyClaudeDesktop3pConfig(cfg, paths, {
        forceDirect: Boolean(flags.forceDirect),
        ccSwitchActivated,
      });
      if (resDesktop.applied) {
        console.log(`[ok] Claude Desktop (3p) mode=${resDesktop.mode} -> ${resDesktop.gatewayUrl}`);
      }
    }

    // Step 5: Optional logon autostart
    const wantAutostart = rl
      ? await askYesNo(rl, "\nEnable automatic background start on OS login?", true)
      : false;
    if (wantAutostart) {
      const auto = installAutostart({ homeDir });
      console.log(`[ok] Autostart installed (${auto.platform}): ${auto.path}`);
    }

    // Step 6: Live self-check
    const check = await verifyLocalBridge(cfg);
    console.log(
      check.ok
        ? `\n[ready] Live smoke check passed (/health + /v1/messages/count_tokens = ${check.countTokens.input_tokens} tokens).`
        : `\n[warn] Live smoke check issue: ${check.error}`,
    );
    console.log("You can now run `claude` (or open Claude Desktop) directly — or switch providers anytime in CC Switch.");
  } finally {
    rl?.close();
  }
}

async function runDoctor(homeDir) {
  const paths = getBridgePaths({ homeDir });
  const cfg = loadConfig(paths.configPath, homeDir);
  const oauth = new ChatGPTOAuthManager({ homeDir });
  const apiCreds = loadApiCredentials(paths.credentialsPath);
  const proxy = detectProxyUrl(cfg.proxyUrl);
  const clients = await inspectClientIntegrations(cfg, { homeDir });
  const smoke = await verifyLocalBridge(cfg);

  console.log("=== claude-chatgpt-bridge doctor ===");
  console.log(`Node.js          : v${process.versions.node}`);
  console.log(`Home directory   : ${paths.homeDir}`);
  console.log(`Auth mode        : ${cfg.authMode || "chatgpt_oauth"}`);
  console.log(`OAuth candidates : ${oauth.loadCandidates().map((c) => `${c.source}(${c.email || c.account_id || "?"})`).join(", ") || "none"}`);
  console.log(`Saved API key    : ${apiCreds ? `${maskSecret(apiCreds.apiKey)} (${apiCreds.format})` : "none"}`);
  console.log(`Upstream target  : ${cfg.authMode === "openai_api" ? cfg.apiUpstreamBaseUrl : cfg.upstreamBaseUrl}`);
  console.log(`Proxy            : ${proxy || "direct"}`);
  console.log(`Daemon /health   : ${smoke.health?.ok ? `OK (port=${smoke.health.port}, uptime=${smoke.health.uptimeSec}s, authReady=${smoke.health.authReady})` : "NOT RUNNING"}`);
  console.log(`count_tokens API : ${smoke.ok ? `OK (sample=${smoke.countTokens.input_tokens} tokens)` : smoke.error}`);
  console.log(`Claude Code      : ${clients.claudeCode.pointsToBridge ? "ACTIVE -> bridge" : clients.claudeCode.baseUrl || "not configured"} (compact=${clients.claudeCode.autoCompactPct || "default"})`);
  if (clients.ccSwitch.found) {
    console.log(
      `CC Switch DB     : ${clients.ccSwitch.providers.map((p) => `${p.app_type}:${p.name}(cur=${p.is_current})`).join(" | ") || "bridge not registered"}`,
    );
  } else {
    console.log("CC Switch DB     : not installed");
  }
  if (clients.claudeDesktop.found) {
    console.log(`Claude Desktop   : ${clients.claudeDesktop.provider} -> ${clients.claudeDesktop.gatewayUrl}`);
  }
}

async function main() {
  checkNodeVersion();
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }
  if (flags.version || command === "version") {
    const pkg = readJsonSafe(path.join(PACKAGE_ROOT, "package.json"));
    console.log(pkg?.version || "1.0.0");
    return;
  }

  const homeDir = getBridgePaths({ homeDir: flags.home }).homeDir;

  if (command === "setup") {
    await runSetupWizard(homeDir, flags);
    return;
  }

  if (command === "login") {
    ensureConfig(homeDir, flags.port ? { port: flags.port } : {});
    await runOAuthFlow(homeDir);
    return;
  }

  if (command === "api-key") {
    ensureConfig(homeDir, flags.port ? { port: flags.port } : {});
    const rl = flags.nonInteractive ? null : readline.createInterface({ input, output });
    try {
      await runApiKeyFlow(homeDir, flags, rl);
    } finally {
      rl?.close();
    }
    return;
  }

  if (command === "start") {
    ensureConfig(homeDir, flags.port ? { port: flags.port } : {});
    const res = await startDaemon({ homeDir });
    console.log(
      res.alreadyRunning
        ? `Bridge already running at http://${res.health.port ? "127.0.0.1:" + res.health.port : "127.0.0.1"}`
        : `Started bridge at port ${res.health.port} (pid=${res.pid})`,
    );
    return;
  }

  if (command === "stop") {
    const res = stopDaemon({ homeDir });
    console.log(res.stopped ? `Stopped bridge (pid=${res.pid}).` : `Bridge not running (${res.reason}).`);
    return;
  }

  if (command === "restart") {
    ensureConfig(homeDir, flags.port ? { port: flags.port } : {});
    stopDaemon({ homeDir });
    await new Promise((r) => setTimeout(r, 300));
    const res = await startDaemon({ homeDir });
    console.log(`Restarted bridge at port ${res.health.port} (pid=${res.pid})`);
    return;
  }

  if (command === "status" || command === "doctor") {
    await runDoctor(homeDir);
    return;
  }

  if (command === "register-ccswitch") {
    const { config: cfg, paths } = ensureConfig(homeDir);
    const res = await registerCCSwitch(cfg, paths, { activate: flags.activate !== false });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === "apply") {
    const { config: cfg, paths } = ensureConfig(homeDir);
    const anyTargetFlag = flags.claudeCode || flags.claudeDesktop || flags.ccSwitch;
    const doCode = anyTargetFlag ? Boolean(flags.claudeCode) : true;
    const doCCS = anyTargetFlag ? Boolean(flags.ccSwitch) : true;
    const doDesktop = anyTargetFlag ? Boolean(flags.claudeDesktop) : true;

    if (doCode) {
      console.log("Claude Code:", JSON.stringify(applyClaudeCodeConfig(cfg, paths)));
    }
    let ccSwitchActivated = false;
    if (doCCS) {
      const resCCS = await registerCCSwitch(cfg, paths, { activate: flags.activate !== false });
      ccSwitchActivated = Boolean(resCCS.activated);
      console.log("CC Switch:", JSON.stringify(resCCS));
    }
    if (doDesktop) {
      console.log(
        "Claude Desktop:",
        JSON.stringify(applyClaudeDesktop3pConfig(cfg, paths, { forceDirect: Boolean(flags.forceDirect), ccSwitchActivated })),
      );
    }
    return;
  }

  if (command === "autostart") {
    ensureConfig(homeDir);
    const res = flags.remove ? removeAutostart({ homeDir }) : installAutostart({ homeDir });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(`[ccbg] Error: ${err.message}`);
  process.exit(1);
});

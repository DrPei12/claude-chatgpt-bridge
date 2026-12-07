import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { detectProxyUrl } from "./auth.mjs";
import { loadConfig } from "./config.mjs";
import { EXAMPLE_CONFIG_PATH, getBridgePaths, PACKAGE_ROOT } from "./paths.mjs";

/**
 * Sync the lightweight runtime modules into <homeDir>/runtime so npx/ephemeral launches stay durable.
 */
export function syncRuntimeFiles(homeDir) {
  const paths = getBridgePaths({ homeDir });
  const runtimeDir = path.join(paths.homeDir, "runtime");
  const runtimeSrcDir = path.join(runtimeDir, "src");
  fs.mkdirSync(runtimeSrcDir, { recursive: true });

  const pkgSrc = path.join(PACKAGE_ROOT, "package.json");
  if (fs.existsSync(pkgSrc)) {
    fs.copyFileSync(pkgSrc, path.join(runtimeDir, "package.json"));
  }
  if (fs.existsSync(EXAMPLE_CONFIG_PATH)) {
    fs.copyFileSync(EXAMPLE_CONFIG_PATH, path.join(runtimeDir, "config.example.json"));
  }
  const srcDir = path.join(PACKAGE_ROOT, "src");
  for (const name of fs.readdirSync(srcDir)) {
    if (name.endsWith(".mjs")) {
      fs.copyFileSync(path.join(srcDir, name), path.join(runtimeSrcDir, name));
    }
  }
  return { runtimeDir, serverScript: path.join(runtimeSrcDir, "server.mjs") };
}

export function readPid(pidPath) {
  try {
    if (!fs.existsSync(pidPath)) return null;
    const n = Number(fs.readFileSync(pidPath, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function queryHealth(cfg) {
  const url = `http://${cfg.host}:${cfg.port}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.service === "claude-chatgpt-bridge" ? json : null;
  } catch {
    return null;
  }
}

export async function waitForHealth(cfg, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await queryHealth(cfg);
    if (health?.ok) return health;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

export async function startDaemon(opts = {}) {
  const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
  const cfg = loadConfig(paths.configPath, paths.homeDir);

  const existingHealth = await queryHealth(cfg);
  const existingPid = readPid(paths.pidPath);
  if (existingHealth?.ok) {
    return { alreadyRunning: true, pid: existingPid, health: existingHealth, paths };
  }

  const { serverScript } = syncRuntimeFiles(paths.homeDir);
  const entry = opts.serverScript || serverScript;
  const proxy = detectProxyUrl(cfg.proxyUrl);

  const env = {
    ...process.env,
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
  }

  const nodeArgs = [];
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 23 || Number(process.versions.node.split(".")[1]) >= 21) {
    nodeArgs.push("--use-env-proxy");
  }
  nodeArgs.push(entry, "--home", paths.homeDir);

  fs.mkdirSync(paths.homeDir, { recursive: true });
  const logFd = fs.openSync(paths.logPath, "a");
  const child = spawn(process.execPath, nodeArgs, {
    cwd: paths.homeDir,
    env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "ignore", logFd],
  });
  fs.closeSync(logFd);
  child.unref();

  const health = await waitForHealth(cfg, opts.timeoutMs || 10000);
  if (!health) {
    let tail = "";
    try {
      tail = fs.readFileSync(paths.logPath, "utf8").trim().split(/\r?\n/).slice(-5).join(" | ");
    } catch {}
    throw new Error(
      `Bridge daemon failed to pass /health on http://${cfg.host}:${cfg.port} within timeout. Check ${paths.logPath}${tail ? ` (tail: ${tail})` : ""}`,
    );
  }
  return { alreadyRunning: false, pid: child.pid, health, paths };
}

export function stopDaemon(opts = {}) {
  const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
  const pid = readPid(paths.pidPath);
  if (!pid) {
    return { stopped: false, reason: "pid_not_found", pidPath: paths.pidPath };
  }
  if (!isPidAlive(pid)) {
    try {
      fs.unlinkSync(paths.pidPath);
    } catch {}
    return { stopped: false, reason: "not_running", pid, pidPath: paths.pidPath };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore" });
    }
  }
  try {
    fs.unlinkSync(paths.pidPath);
  } catch {}
  return { stopped: true, pid, pidPath: paths.pidPath };
}

export function getAutostartTarget(opts = {}) {
  const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
  if (process.platform === "win32") {
    return {
      platform: "win32",
      path: path.join(paths.appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "ClaudeChatGPTBridge.vbs"),
    };
  }
  if (process.platform === "darwin") {
    return {
      platform: "darwin",
      path: path.join(paths.userHome, "Library", "LaunchAgents", "io.drpei12.claude-chatgpt-bridge.plist"),
    };
  }
  return {
    platform: "linux",
    path: path.join(paths.userHome, ".config", "systemd", "user", "claude-chatgpt-bridge.service"),
  };
}

export function installAutostart(opts = {}) {
  const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
  const { serverScript } = syncRuntimeFiles(paths.homeDir);
  const target = getAutostartTarget(opts);
  fs.mkdirSync(path.dirname(target.path), { recursive: true });

  if (target.platform === "win32") {
    const escapedNode = process.execPath.replaceAll('"', '""');
    const escapedScript = serverScript.replaceAll('"', '""');
    const escapedHome = paths.homeDir.replaceAll('"', '""');
    const content = [
      'Set WshShell = CreateObject("WScript.Shell")',
      `WshShell.Run """${escapedNode}"" --use-env-proxy ""${escapedScript}"" --home ""${escapedHome}""", 0, False`,
      "",
    ].join("\r\n");
    fs.writeFileSync(target.path, content, "utf8");
    return { installed: true, ...target };
  }

  if (target.platform === "darwin") {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.drpei12.claude-chatgpt-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>--use-env-proxy</string>
    <string>${serverScript}</string>
    <string>--home</string>
    <string>${paths.homeDir}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${paths.logPath}</string>
  <key>StandardErrorPath</key><string>${paths.logPath}</string>
</dict>
</plist>
`;
    fs.writeFileSync(target.path, plist, "utf8");
    return { installed: true, ...target };
  }

  const unit = `[Unit]
Description=Claude ChatGPT Local Bridge
After=network-online.target

[Service]
Type=simple
ExecStart=${process.execPath} --use-env-proxy ${serverScript} --home ${paths.homeDir}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  fs.writeFileSync(target.path, unit, "utf8");
  return { installed: true, ...target };
}

export function removeAutostart(opts = {}) {
  const target = getAutostartTarget(opts);
  if (fs.existsSync(target.path)) {
    fs.unlinkSync(target.path);
    return { removed: true, ...target };
  }
  return { removed: false, ...target };
}

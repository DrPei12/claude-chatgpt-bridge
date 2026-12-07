import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { PACKAGE_ROOT } from "../src/paths.mjs";

const execFileAsync = promisify(execFile);

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test("CLI end-to-end: api-key, start, doctor (masked secret), and stop in isolated home", async (t) => {
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "ccbg-cli-e2e-"));
  const bridgeHome = path.join(userHome, ".local", "claude-chatgpt-bridge");
  const cliPath = path.join(PACKAGE_ROOT, "bin", "cli.mjs");
  const port = await getFreePort();

  const childEnv = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    LOCALAPPDATA: path.join(userHome, "AppData", "Local"),
    APPDATA: path.join(userHome, "AppData", "Roaming"),
    CCBG_HOME: bridgeHome,
    CCBG_PLAIN_SECRETS: "1",
    OPENAI_API_KEY: "",
  };

  t.after(async () => {
    await execFileAsync(process.execPath, [cliPath, "stop", "--home", bridgeHome], { env: childEnv }).catch(() => {});
    fs.rmSync(userHome, { recursive: true, force: true });
  });

  // 1. Save API key via CLI
  const apiRes = await execFileAsync(
    process.execPath,
    [
      cliPath,
      "api-key",
      "--home",
      bridgeHome,
      "--port",
      String(port),
      "--api-key",
      "sk-e2e-secret-9988776655",
      "--base-url",
      "https://api.openai.com/v1",
      "--model",
      "gpt-5.4",
      "--non-interactive",
    ],
    { env: childEnv },
  );
  assert.match(apiRes.stdout, /sk-e2e\.\.\.6655/);
  assert.equal(apiRes.stdout.includes("sk-e2e-secret-9988776655"), false);

  // 2. Start detached daemon
  const startRes = await execFileAsync(process.execPath, [cliPath, "start", "--home", bridgeHome], { env: childEnv });
  assert.match(startRes.stdout, new RegExp(`port ${port}`));

  // 3. Apply to Claude Code & inspect via doctor
  await execFileAsync(process.execPath, [cliPath, "apply", "--home", bridgeHome, "--claude-code"], { env: childEnv });
  const docRes = await execFileAsync(process.execPath, [cliPath, "doctor", "--home", bridgeHome], { env: childEnv });
  assert.match(docRes.stdout, /Daemon \/health\s+: OK/);
  assert.match(docRes.stdout, /count_tokens API : OK/);
  assert.match(docRes.stdout, /Claude Code\s+: ACTIVE -> bridge/);
  assert.equal(docRes.stdout.includes("sk-e2e-secret-9988776655"), false);

  // 4. Stop daemon
  const stopRes = await execFileAsync(process.execPath, [cliPath, "stop", "--home", bridgeHome], { env: childEnv });
  assert.match(stopRes.stdout, /Stopped bridge/);
});

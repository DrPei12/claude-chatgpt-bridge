import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ensureConfig, updateConfig } from "../src/config.mjs";
import { saveApiCredentials } from "../src/secrets.mjs";
import { createBridgeServer } from "../src/server.mjs";

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ccbg-server-test-"));
}

function makeFakeJwt(accountId, expOffsetSec = 3600) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + expOffsetSec,
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, email: "tester@example.com" },
    }),
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

test("bridge serves /health, /v1/messages/count_tokens, streaming OAuth zstd, API mode, and canonical HTTP 400", async (t) => {
  const homeDir = makeTempHome();
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const recordedUpstream = [];
  let nextUpstreamScenario = "success";

  const mockUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBuf = Buffer.concat(chunks);
    const decoded =
      req.headers["content-encoding"] === "zstd"
        ? zlib.zstdDecompressSync(rawBuf).toString("utf8")
        : rawBuf.toString("utf8");

    recordedUpstream.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(decoded),
    });

    if (nextUpstreamScenario === "context_overflow") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          type: "response.failed",
          response: {
            error: {
              code: "context_length_exceeded",
              message: "Your input exceeds the context window of this model.",
            },
          },
        })}\n\n`,
      );
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning" } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "pondering" })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "pondering" }], encrypted_content: "enc_payload_1" } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Hello from GPT!" })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 1, content_index: 0 })}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 2400,
            output_tokens: 18,
            input_tokens_details: { cached_tokens: 1900 },
          },
        },
      })}\n\n`,
    );
    res.end();
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockUpstream.close(resolve)));
  const upstreamPort = mockUpstream.address().port;

  const { paths } = ensureConfig(homeDir, {
    port: 0,
    authMode: "chatgpt_oauth",
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/backend-api/codex`,
    apiUpstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    proxyUrl: "",
  });

  fs.writeFileSync(
    paths.tokenCachePath,
    JSON.stringify({
      access_token: makeFakeJwt("acct_test_123"),
      refresh_token: "rt_dummy",
      account_id: "acct_test_123",
      expires_at: Date.now() + 3600_000,
    }),
  );

  const bridge = createBridgeServer({ homeDir, userHome: homeDir, port: 0, quiet: true });
  const { port } = await bridge.start({ writePid: false });
  t.after(() => bridge.close());

  const base = `http://127.0.0.1:${port}`;

  // 1. /health
  const hRes = await fetch(`${base}/health`);
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.equal(hJson.ok, true);
  assert.equal(hJson.authMode, "chatgpt_oauth");
  assert.equal(hJson.authReady, true);

  // 2. /v1/messages/count_tokens
  const ctRes = await fetch(`${base}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5", messages: [{ role: "user", content: "Count these words." }] }),
  });
  assert.equal(ctRes.status, 200);
  const ctJson = await ctRes.json();
  assert.ok(ctJson.input_tokens > 0);

  // 3. Streaming ChatGPT OAuth request (zstd + non-zero message_start + real message_delta)
  const msgRes = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-opus-5",
      stream: true,
      thinking: { type: "enabled", budget_tokens: 16000 },
      messages: [{ role: "user", content: "Say hi" }],
    }),
  });
  assert.equal(msgRes.status, 200);
  const sseText = await msgRes.text();
  assert.match(sseText, /event: message_start/);
  assert.match(sseText, /"thinking":"pondering"/);
  assert.match(sseText, /"signature":"ccbg_/);
  assert.match(sseText, /"text":"Hello from GPT!"/);
  assert.match(sseText, /"cache_read_input_tokens":1900/);
  assert.match(sseText, /"input_tokens":500/);

  assert.equal(recordedUpstream[0].headers["content-encoding"], "zstd");
  assert.equal(recordedUpstream[0].headers["chatgpt-account-id"], "acct_test_123");
  assert.equal(recordedUpstream[0].body.model, "gpt-6.2-sol");

  // 4. Deferred stream error: context_length_exceeded -> HTTP 400 prompt is too long
  nextUpstreamScenario = "context_overflow";
  const ovRes = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5", stream: true, messages: [{ role: "user", content: "huge" }] }),
  });
  assert.equal(ovRes.status, 400);
  const ovJson = await ovRes.json();
  assert.equal(ovJson.error.type, "invalid_request_error");
  assert.match(ovJson.error.message, /^prompt is too long: \d+ tokens > \d+ maximum$/);

  // 5. Switch to OpenAI API Key mode -> plain JSON body, Authorization Bearer sk-..., no chatgpt-account-id
  nextUpstreamScenario = "success";
  saveApiCredentials(paths.credentialsPath, { apiKey: "sk-test-1234567890", baseUrl: `http://127.0.0.1:${upstreamPort}/v1` }, { useDpapi: false });
  updateConfig(homeDir, { authMode: "openai_api", defaultModel: "gpt-5.4", modelRoutes: { "claude-opus-5": "gpt-5.4" } });

  const apiRes = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(apiRes.status, 200);
  const apiJson = await apiRes.json();
  assert.equal(apiJson.content.find((b) => b.type === "text")?.text, "Hello from GPT!");
  assert.equal(recordedUpstream[2].url, "/v1/responses");
  assert.equal(recordedUpstream[2].headers.authorization, "Bearer sk-test-1234567890");
  assert.equal(recordedUpstream[2].headers["chatgpt-account-id"], undefined);
  assert.equal(recordedUpstream[2].headers["content-encoding"], undefined);
  assert.equal(recordedUpstream[2].body.model, "gpt-5.4");
});

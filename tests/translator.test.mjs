import assert from "node:assert/strict";
import test from "node:test";
import { loadDefaultConfig } from "../src/config.mjs";
import {
  anthropicToResponses,
  deriveCacheKey,
  mapEffort,
  normalizeEffortForModel,
  packMeta,
  resolveModel,
  TokenCalibrator,
  unpackMeta,
} from "../src/translator.mjs";

test("resolveModel maps Claude aliases and passes through GPT/o-series models", () => {
  const cfg = loadDefaultConfig();
  assert.equal(resolveModel("claude-opus-5", cfg), "gpt-6.2-sol");
  assert.equal(resolveModel("claude-fable-5", cfg), "gpt-6.2-astra");
  assert.equal(resolveModel("claude-sonnet-4-6-20260501", cfg), "gpt-6.1-terra");
  assert.equal(resolveModel("claude-haiku-4-5-20251001", cfg), "gpt-6-luna");
  assert.equal(resolveModel("gpt-5.4", cfg), "gpt-5.4");
  assert.equal(resolveModel("o3-pro", cfg), "o3-pro");
});

test("normalizeEffortForModel clamps none/minimal to low on reasoning-required models", () => {
  assert.equal(normalizeEffortForModel("none", "gpt-6.2-sol"), "low");
  assert.equal(normalizeEffortForModel("minimal", "gpt-6.2-astra"), "low");
  assert.equal(normalizeEffortForModel("none", "gpt-5.4"), "low");
  assert.equal(normalizeEffortForModel("none", "o3"), "low");
  assert.equal(normalizeEffortForModel("none", "gpt-4o"), "none");

  const cfg = loadDefaultConfig();
  assert.equal(
    mapEffort({ model: "claude-opus-5", thinking: { type: "disabled" } }, cfg, "gpt-6.2-sol"),
    "low",
  );
  assert.equal(
    mapEffort({ output_config: { effort: "max" } }, cfg, "gpt-6.2-sol"),
    "xhigh",
  );
});

test("anthropicToResponses preserves tool calls, images, and fixed-chunk encrypted reasoning pruning", () => {
  const cfg = {
    ...loadDefaultConfig(),
    pruneOldEncryptedReasoning: true,
    reasoningKeepMinMessages: 40,
    reasoningPruneChunkSize: 100,
  };

  const messages = [];
  for (let i = 0; i < 145; i++) {
    if (i % 2 === 0) {
      messages.push({ role: "user", content: `turn ${i}` });
    } else {
      messages.push({
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: `thought ${i}`,
            signature: packMeta({ id: `rs_${i}`, summary: [], encrypted_content: `enc_${i}` }),
          },
          { type: "text", text: `reply ${i}` },
        ],
      });
    }
  }
  messages.push({
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_123", name: "Bash", input: { command: "echo hi" } }],
  });
  messages.push({
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_123",
        content: [
          { type: "text", text: "ok" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
    ],
  });

  const { payload, prunedReasoningCount, reasoningCutoff } = anthropicToResponses(
    {
      model: "claude-opus-5",
      system: "Be concise.",
      messages,
      tools: [{ name: "Bash", description: "Run shell", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
    },
    cfg,
    { "x-claude-code-session-id": "sess-1" },
  );

  assert.equal(reasoningCutoff, 100);
  assert.ok(prunedReasoningCount > 0);
  const keptReasoning = payload.input.filter((item) => item.type === "reasoning");
  assert.ok(keptReasoning.length > 0);
  assert.equal(keptReasoning[0].id, "rs_101");

  const fnCall = payload.input.find((item) => item.type === "function_call");
  assert.equal(fnCall.call_id, "toolu_123");
  const fnOut = payload.input.find((item) => item.type === "function_call_output");
  assert.equal(fnOut.call_id, "toolu_123");
  assert.ok(Array.isArray(fnOut.output));
  assert.equal(fnOut.output[1].type, "input_image");
  assert.equal(payload.store, false);
  assert.deepEqual(payload.include, ["reasoning.encrypted_content"]);
});

test("TokenCalibrator ignores redacted_thinking ciphertext blobs and calibrates EMA", () => {
  const cal = new TokenCalibrator();
  const hugeBlob = "A".repeat(20000);
  const est = cal.estimate(
    {
      model: "claude-opus-5",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "redacted_thinking", data: hugeBlob }, { type: "text", text: "ok" }] },
      ],
    },
    "gpt-6.2-sol",
    "k1",
  );
  assert.ok(est.total < 200, `expected ciphertext blob ignored, got ${est.total}`);

  cal.observe("gpt-6.2-sol", "k1", 1000, 1500);
  const est2 = cal.estimate(
    { model: "claude-opus-5", messages: [{ role: "user", content: "x".repeat(3800) }] },
    "gpt-6.2-sol",
    "k1",
  );
  assert.ok(est2.total > 1200);
  assert.ok(est2.estCached > 0);
  assert.equal(unpackMeta(packMeta({ a: 1 })).a, 1);
  assert.equal(deriveCacheKey({ system: "s", messages: [{ role: "user", content: "u" }] }, "m", {}), deriveCacheKey({ system: "s", messages: [{ role: "user", content: "u" }] }, "m", {}));
});

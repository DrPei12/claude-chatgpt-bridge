import crypto from "node:crypto";

const PACK_PREFIX = "ccbg_";

export function packMeta(obj) {
  return PACK_PREFIX + Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

export function unpackMeta(str) {
  if (typeof str !== "string" || !str.startsWith(PACK_PREFIX)) return null;
  try {
    return JSON.parse(Buffer.from(str.slice(PACK_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function normalizeCallId(id) {
  if (typeof id === "string" && /^[-a-zA-Z0-9_]{1,64}$/.test(id)) return id;
  return (
    "call_" +
    crypto
      .createHash("sha256")
      .update(String(id || crypto.randomUUID()))
      .digest("base64url")
      .slice(0, 32)
  );
}

export function resolveModel(requestedModel, config) {
  const raw = String(requestedModel || "").trim();
  if (!raw) return config.defaultModel || "gpt-6.2-sol";
  if (raw.startsWith("gpt-") || raw.startsWith("o1") || raw.startsWith("o3") || raw.startsWith("o4")) {
    return raw;
  }
  const routes = config.modelRoutes || {};
  if (routes[raw]) return routes[raw];
  const lower = raw.toLowerCase();
  for (const [key, target] of Object.entries(routes)) {
    if (lower.startsWith(key.toLowerCase())) return target;
  }
  if (lower.includes("haiku")) return routes["claude-haiku-4-5"] || "gpt-6-luna";
  if (lower.includes("sonnet")) return routes["claude-sonnet-5"] || "gpt-6.1-terra";
  if (lower.includes("fable")) return routes["claude-fable-5"] || "gpt-6.2-astra";
  if (lower.includes("opus")) return routes["claude-opus-5"] || "gpt-6.2-sol";
  return config.defaultModel || "gpt-6.2-sol";
}

function extractTextFromBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === "text" || typeof b.text === "string"))
    .map((b) => String(b.text ?? ""))
    .join("\n");
}

function convertUserBlock(block) {
  if (!block || typeof block !== "object") return null;
  if (block.type === "text") {
    return { type: "input_text", text: String(block.text ?? "") };
  }
  if (block.type === "image") {
    if (block.source?.type === "base64" && block.source.data && block.source.media_type) {
      return {
        type: "input_image",
        image_url: `data:${block.source.media_type};base64,${block.source.data}`,
      };
    }
    if (block.source?.type === "url" && block.source.url) {
      return { type: "input_image", image_url: block.source.url };
    }
  }
  if (block.type === "document") {
    if (block.source?.type === "text" && typeof block.source.data === "string") {
      return { type: "input_text", text: block.source.data };
    }
    if (block.source?.type === "content" && Array.isArray(block.source.content)) {
      return { type: "input_text", text: extractTextFromBlocks(block.source.content) };
    }
  }
  return null;
}

function formatToolResultOutput(content, isError) {
  let out;
  if (typeof content === "string") {
    out = content;
  } else if (Array.isArray(content)) {
    const parts = [];
    let hasImage = false;
    for (const b of content) {
      if (b?.type === "image") {
        hasImage = true;
        const converted = convertUserBlock(b);
        if (converted) parts.push(converted);
      } else if (b?.type === "text") {
        parts.push({ type: "input_text", text: String(b.text ?? "") });
      } else if (b != null) {
        parts.push({ type: "input_text", text: JSON.stringify(b) });
      }
    }
    if (hasImage) {
      if (isError) parts.unshift({ type: "input_text", text: "[Tool Error]" });
      return parts;
    }
    out = parts.map((p) => p.text).join("\n");
  } else if (content == null) {
    out = "";
  } else {
    out = JSON.stringify(content);
  }
  if (isError && typeof out === "string" && !out.startsWith("[Tool Error]")) {
    return `[Tool Error]\n${out}`;
  }
  return out;
}

export function sanitizeJsonSchema(schema) {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} };
  }
  const copy = structuredClone(schema);
  delete copy.$schema;
  if (!copy.type) copy.type = "object";
  if (copy.type === "object" && !copy.properties) copy.properties = {};
  return copy;
}

export function deriveCacheKey(body, targetModel, headers) {
  const explicitSession =
    headers?.["x-claude-code-session-id"] ||
    headers?.["x-session-id"] ||
    body?.metadata?.user_id;
  const sysText = extractTextFromBlocks(body?.system).slice(0, 2048);
  const firstUser = Array.isArray(body?.messages)
    ? body.messages.find((m) => m?.role === "user")
    : null;
  const firstUserText = firstUser ? extractTextFromBlocks(firstUser.content).slice(0, 512) : "";
  const seed = explicitSession
    ? `cc:${explicitSession}:${targetModel}`
    : `cc:${targetModel}:${sysText}:${firstUserText}`;
  return "ccbg_" + crypto.createHash("sha256").update(seed).digest("hex").slice(0, 48);
}

export function normalizeEffortForModel(effort, targetModel) {
  if (!effort) return effort;
  const m = String(targetModel || "").toLowerCase();
  // Reasoning-required models reject 'none'/'minimal'; clamp to 'low'.
  if ((effort === "none" || effort === "minimal") && /^(gpt-6\.[12]|gpt-5|o[134])/.test(m)) {
    return "low";
  }
  return effort;
}

export function mapEffort(body, config, targetModel) {
  if (body?.thinking?.type === "disabled") return normalizeEffortForModel("none", targetModel);
  if (config.effortOverride) return normalizeEffortForModel(config.effortOverride, targetModel);
  const raw = body?.output_config?.effort;
  if (typeof raw === "string") {
    const e = raw.toLowerCase();
    if (e === "max" || e === "xhigh") return "xhigh";
    if (["none", "minimal", "low", "medium", "high"].includes(e)) return normalizeEffortForModel(e, targetModel);
  }
  if (body?.thinking?.type === "enabled" || body?.thinking?.type === "adaptive") {
    const budget = Number(body.thinking.budget_tokens || 0);
    if (budget > 0 && budget <= 4096) return "low";
    if (budget > 4096 && budget <= 16384) return "medium";
    return "high";
  }
  return undefined;
}

/**
 * Translate an Anthropic Messages request body into an OpenAI Responses request payload.
 * Preserves prompt cache prefixes, tool call pairing, and bounded encrypted reasoning round-trips.
 */
export function anthropicToResponses(body, config, headers) {
  const targetModel = resolveModel(body.model, config);
  const instructions =
    extractTextFromBlocks(body.system).trim() ||
    "You are Claude Code, an expert software engineering assistant.";
  const input = [];

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const pruneReasoning = config.pruneOldEncryptedReasoning !== false;
  const keepMinMessages = Math.max(4, Number(config.reasoningKeepMinMessages ?? 40));
  const pruneChunkSize = Math.max(20, Number(config.reasoningPruneChunkSize ?? 100));
  const reasoningCutoff =
    pruneReasoning && rawMessages.length > keepMinMessages
      ? Math.floor((rawMessages.length - keepMinMessages) / pruneChunkSize) * pruneChunkSize
      : 0;
  let prunedReasoningCount = 0;

  for (let msgIdx = 0; msgIdx < rawMessages.length; msgIdx++) {
    const msg = rawMessages[msgIdx];
    if (!msg || typeof msg !== "object") continue;

    if (msg.role === "system" || msg.role === "developer") {
      const txt = extractTextFromBlocks(msg.content);
      if (txt) input.push({ role: "developer", content: [{ type: "input_text", text: txt }] });
      continue;
    }

    if (msg.role === "user") {
      const rawBlocks =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content
            : [];
      let pending = [];
      const flushUser = () => {
        if (pending.length) {
          input.push({ type: "message", role: "user", content: pending });
          pending = [];
        }
      };
      for (const b of rawBlocks) {
        if (b?.type === "tool_result") {
          flushUser();
          input.push({
            type: "function_call_output",
            call_id: normalizeCallId(b.tool_use_id),
            output: formatToolResultOutput(b.content, b.is_error),
          });
        } else {
          const converted = convertUserBlock(b);
          if (converted) pending.push(converted);
        }
      }
      flushUser();
      continue;
    }

    if (msg.role === "assistant") {
      const rawBlocks =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : Array.isArray(msg.content)
            ? msg.content
            : [];
      let pendingText = [];
      const flushAssistantText = () => {
        if (pendingText.length) {
          input.push({
            type: "message",
            role: "assistant",
            status: "completed",
            content: pendingText,
          });
          pendingText = [];
        }
      };
      for (const b of rawBlocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking" || b.type === "redacted_thinking") {
          const meta = unpackMeta(b.signature || b.data);
          if (meta && meta.encrypted_content) {
            if (msgIdx < reasoningCutoff) {
              prunedReasoningCount++;
              continue;
            }
            flushAssistantText();
            input.push({
              type: "reasoning",
              ...(meta.id ? { id: meta.id } : {}),
              summary: Array.isArray(meta.summary)
                ? meta.summary
                : b.thinking
                  ? [{ type: "summary_text", text: b.thinking }]
                  : [],
              encrypted_content: meta.encrypted_content,
            });
          }
        } else if (b.type === "text") {
          const txt = String(b.text ?? "");
          if (txt.length > 0) {
            pendingText.push({ type: "output_text", text: txt, annotations: [] });
          }
        } else if (b.type === "tool_use") {
          flushAssistantText();
          input.push({
            type: "function_call",
            call_id: normalizeCallId(b.id),
            name: b.name,
            arguments: typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? {}),
            status: "completed",
          });
        }
      }
      flushAssistantText();
    }
  }

  const tools = [];
  for (const t of body.tools || []) {
    if (!t || typeof t !== "object") continue;
    if (t.type && t.type !== "custom" && t.type !== "function" && !t.input_schema) continue;
    if (typeof t.name !== "string" || !t.name) continue;
    tools.push({
      type: "function",
      name: t.name,
      description: String(t.description ?? ""),
      parameters: sanitizeJsonSchema(t.input_schema || t.parameters),
      strict: false,
    });
  }

  let tool_choice = "auto";
  if (body.tool_choice) {
    const tc = body.tool_choice;
    if (tc === "none" || tc.type === "none") tool_choice = "none";
    else if (tc === "any" || tc === "required" || tc.type === "any") tool_choice = "required";
    else if (tc.type === "tool" && tc.name) tool_choice = { type: "function", name: tc.name };
    else tool_choice = "auto";
  }

  const cacheKey = deriveCacheKey(body, targetModel, headers);
  const payload = {
    model: targetModel,
    store: false,
    stream: true,
    instructions,
    input,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: cacheKey,
    parallel_tool_calls: body.tool_choice?.disable_parallel_tool_use === true ? false : true,
  };

  if (tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = tool_choice;
  }

  const effort = mapEffort(body, config, targetModel);
  if (effort !== undefined) {
    payload.reasoning = effort === "none" ? { effort: "none" } : { effort, summary: "auto" };
  }

  if (body.output_config?.format?.type === "json_schema" && body.output_config.format.schema) {
    payload.text = {
      format: {
        type: "json_schema",
        name: "response",
        schema: body.output_config.format.schema,
        strict: true,
      },
    };
  }

  return { payload, targetModel, cacheKey, prunedReasoningCount, reasoningCutoff };
}

/** Lightweight fast token estimator with online EMA calibration against real OpenAI usage. */
export class TokenCalibrator {
  constructor() {
    this.ratios = new Map();
    this.lastSessionCache = new Map();
  }

  rawEstimateText(text) {
    if (!text) return 0;
    let ascii = 0;
    let other = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) < 128) ascii++;
      else other++;
    }
    return Math.ceil(ascii / 3.8 + other * 1.35);
  }

  rawEstimateAnthropicRequest(body) {
    let total = 24;
    if (body.system) total += this.rawEstimateText(extractTextFromBlocks(body.system));
    if (Array.isArray(body.tools)) {
      total += this.rawEstimateText(JSON.stringify(body.tools));
    }
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        total += 6;
        if (typeof m?.content === "string") {
          total += this.rawEstimateText(m.content);
        } else if (Array.isArray(m?.content)) {
          for (const b of m.content) {
            if (!b) continue;
            if (b.type === "text") total += this.rawEstimateText(b.text);
            else if (b.type === "thinking") total += this.rawEstimateText(b.thinking);
            else if (b.type === "redacted_thinking") total += 16;
            else if (b.type === "tool_use")
              total += this.rawEstimateText(b.name) + this.rawEstimateText(JSON.stringify(b.input ?? {})) + 12;
            else if (b.type === "tool_result")
              total += this.rawEstimateText(typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? "")) + 8;
            else if (b.type === "image") total += 1200;
            else total += this.rawEstimateText(JSON.stringify(b));
          }
        }
      }
    }
    return Math.max(1, total);
  }

  estimate(body, model, cacheKey) {
    const raw = this.rawEstimateAnthropicRequest(body);
    const ratio = this.ratios.get(model) ?? 1.0;
    const total = Math.max(1, Math.round(raw * ratio));
    const prevTotal = cacheKey ? this.lastSessionCache.get(cacheKey) : undefined;
    const estCached =
      prevTotal && prevTotal > 1024 && total > prevTotal ? Math.min(total - 1, Math.floor(prevTotal * 0.92)) : 0;
    const estUncached = Math.max(1, total - estCached);
    return { raw, total, estUncached, estCached };
  }

  observe(model, cacheKey, rawEst, realTotalInput) {
    if (rawEst > 100 && realTotalInput > 100) {
      const sample = Math.min(2.5, Math.max(0.45, realTotalInput / rawEst));
      const prev = this.ratios.get(model);
      this.ratios.set(model, prev === undefined ? sample : prev * 0.7 + sample * 0.3);
    }
    if (cacheKey && realTotalInput > 0) {
      this.lastSessionCache.set(cacheKey, realTotalInput);
      if (this.lastSessionCache.size > 500) {
        const oldest = this.lastSessionCache.keys().next().value;
        this.lastSessionCache.delete(oldest);
      }
    }
  }
}

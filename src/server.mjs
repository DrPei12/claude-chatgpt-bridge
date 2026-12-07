import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { ChatGPTOAuthManager, detectProxyUrl, resolveUpstreamRequestConfig } from "./auth.mjs";
import { loadConfig } from "./config.mjs";
import { getBridgePaths } from "./paths.mjs";
import { loadApiCredentials } from "./secrets.mjs";
import { anthropicToResponses, packMeta, resolveModel, TokenCalibrator } from "./translator.mjs";

export class UploadGate {
  constructor() {
    this.active = 0;
    this.queue = [];
  }

  get pending() {
    return this.queue.length;
  }

  acquire(limit, signal) {
    const cap = Math.max(1, limit || 2);
    if (signal?.aborted) return Promise.reject(new Error("Client aborted request."));
    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this._release(cap);
      };
    };
    if (this.active < cap) {
      this.active++;
      return Promise.resolve({ waitMs: 0, release: makeRelease() });
    }
    const enqueuedAt = Date.now();
    return new Promise((resolve, reject) => {
      const entry = { cap, resolve: null };
      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject(new Error("Client aborted request."));
      };
      entry.resolve = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve({ waitMs: Date.now() - enqueuedAt, release: makeRelease() });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  _release(defaultCap) {
    this.active = Math.max(0, this.active - 1);
    while (this.queue.length > 0) {
      const next = this.queue[0];
      const cap = Math.max(1, next.cap || defaultCap || 2);
      if (this.active >= cap) break;
      this.queue.shift();
      this.active++;
      next.resolve();
    }
  }
}

export function redactSecrets(text) {
  return String(text || "")
    .replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/gi, "Bearer <redacted>")
    .replace(/sk-[A-Za-z0-9_\-]{10,}/g, "sk-<redacted>");
}

export function formatError(err) {
  if (!err) return "Unknown error";
  const msg = err.message || String(err);
  const cause = err.cause;
  if (cause && typeof cause === "object") {
    const detail = [cause.code, cause.syscall, cause.message].filter(Boolean).join(": ");
    if (detail && !msg.includes(detail)) return redactSecrets(`${msg} (${detail})`);
  }
  return redactSecrets(msg);
}

export function classifyUpstreamError(err, estTotal = 0) {
  const rawMsg = formatError(err);
  const code = String(err?.code || "");
  const combined = `${code} ${rawMsg}`;
  if (/context_length_exceeded|exceeds the context window|maximum context length|prompt is too long|input is too long/i.test(combined)) {
    const limit = estTotal > 300000 ? 925000 : Math.max(100000, Math.floor((estTotal || 200000) * 0.96));
    const reported = Math.max(estTotal || 0, limit + 1000);
    return {
      status: 400,
      type: "invalid_request_error",
      message: `prompt is too long: ${reported} tokens > ${limit} maximum`,
    };
  }
  if (err?.status === 429 || /rate_limit_exceeded|too many requests/i.test(combined)) {
    return { status: 429, type: "rate_limit_error", message: rawMsg };
  }
  if (err?.status === 529 || /server_is_overloaded|currently overloaded/i.test(combined)) {
    return { status: 529, type: "overloaded_error", message: rawMsg };
  }
  if (err?.status === 401) {
    return { status: 401, type: "authentication_error", message: rawMsg };
  }
  if (err?.status >= 400 && err?.status < 500) {
    return { status: err.status, type: "invalid_request_error", message: rawMsg };
  }
  return { status: err?.status || 502, type: "api_error", message: rawMsg };
}

function jitteredDelayMs(attempt) {
  const base = Math.min(3000, 1000 * (attempt + 1));
  return base + Math.floor(Math.random() * 1000);
}

async function readBody(req, maxBytes = 64 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body exceeds 64 MiB limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

function sendAnthropicError(res, status, type, message) {
  if (res.headersSent) {
    try {
      res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}\n\n`);
      res.end();
    } catch {}
    return;
  }
  sendJson(res, status, { type: "error", error: { type, message } });
}

function writeSse(res, eventName, payload) {
  if (res.destroyed || res.writableEnded) return false;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  return true;
}

export async function* parseSseStream(readable) {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  for await (const chunk of readable) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        if (dataLines.length) {
          const dataStr = dataLines.join("\n").trim();
          dataLines = [];
          if (dataStr && dataStr !== "[DONE]") {
            try {
              yield JSON.parse(dataStr);
            } catch {
              // Skip malformed SSE event
            }
          }
        }
        continue;
      }
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
  if (dataLines.length) {
    const dataStr = dataLines.join("\n").trim();
    if (dataStr && dataStr !== "[DONE]") {
      try {
        yield JSON.parse(dataStr);
      } catch {}
    }
  }
}

function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function checkLocalAuth(req, cfg) {
  const mustAuth = Boolean(cfg.requireAuth) || !isLoopbackHost(cfg.host);
  if (!mustAuth || !cfg.bridgeToken) return true;
  const xApiKey = req.headers["x-api-key"];
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" && auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return xApiKey === cfg.bridgeToken || bearer === cfg.bridgeToken;
}

/**
 * Create a self-contained Anthropic Messages <-> OpenAI/ChatGPT Responses HTTP bridge server.
 */
export function createBridgeServer(opts = {}) {
  const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
  const initialCfg = loadConfig(opts.configPath || paths.configPath, paths.homeDir);
  const proxyUrl = detectProxyUrl(initialCfg.proxyUrl);
  if (proxyUrl && !process.env.HTTPS_PROXY) {
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.HTTP_PROXY = proxyUrl;
  }
  process.env.NODE_USE_ENV_PROXY = "1";

  const fetchImpl = opts.fetchImpl || fetch;
  const authManager = opts.authManager || new ChatGPTOAuthManager({ homeDir: paths.homeDir, userHome: paths.userHome, fetchImpl });
  const calibrator = new TokenCalibrator();
  const uploadGate = new UploadGate();
  const hugeUploadGate = new UploadGate();

  const logLine = (msg) => {
    const line = `[${new Date().toISOString()}] ${redactSecrets(msg)}\n`;
    if (opts.quiet !== true) process.stdout.write(line);
    try {
      fs.mkdirSync(path.dirname(paths.logPath), { recursive: true });
      fs.appendFileSync(paths.logPath, line);
    } catch {
      // Ignore log write failure
    }
  };

  async function openUpstreamResponses(payload, cacheKey, cfg, signal) {
    const bodyJson = JSON.stringify(payload);
    const rawBuf = Buffer.from(bodyJson, "utf8");
    const rawBytes = rawBuf.byteLength;
    const connectTimeoutMs = Math.max(500, cfg.upstreamConnectTimeoutMs || 120000);
    const maxRetries = Math.max(0, cfg.maxPreStreamRetries ?? 1);
    const fastRetryMaxMs = Math.max(500, cfg.fastRetryMaxAttemptMs || 15000);
    const largeThreshold = Math.max(16384, cfg.largeUploadThresholdBytes || 262144);
    const hugeThreshold = Math.max(largeThreshold, cfg.hugeUploadThresholdBytes || 1048576);
    const maxConcurrentLarge = Math.max(1, cfg.maxConcurrentLargeUploads || 2);

    let lastError = null;
    let forcedRefresh = false;
    let refreshedOnce = false;
    let totalQueueWaitMs = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) throw new Error("Client aborted request.");
      const upstreamSpec = await resolveUpstreamRequestConfig(cfg, paths, authManager, cacheKey, forcedRefresh);
      forcedRefresh = false;

      const bodyBytes = upstreamSpec.useZstd
        ? new Uint8Array(zlib.zstdCompressSync(rawBuf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } }))
        : new Uint8Array(rawBuf);
      const wireBytes = bodyBytes.byteLength;
      const isHugeUpload = wireBytes >= hugeThreshold;
      const isLargeUpload = wireBytes >= largeThreshold;

      let hugeSlot = null;
      let largeSlot = null;
      const releaseSlots = () => {
        if (largeSlot) {
          largeSlot.release();
          largeSlot = null;
        }
        if (hugeSlot) {
          hugeSlot.release();
          hugeSlot = null;
        }
      };

      try {
        if (isHugeUpload) {
          hugeSlot = await hugeUploadGate.acquire(1, signal);
          totalQueueWaitMs += hugeSlot.waitMs;
        }
        if (isLargeUpload) {
          largeSlot = await uploadGate.acquire(maxConcurrentLarge, signal);
          totalQueueWaitMs += largeSlot.waitMs;
        }
      } catch (e) {
        releaseSlots();
        throw e;
      }

      const attemptStartedAt = Date.now();
      const upstreamAbort = new AbortController();
      const onClientAbort = () => upstreamAbort.abort(new Error("Client aborted request."));
      if (signal.aborted) {
        releaseSlots();
        throw new Error("Client aborted request.");
      }
      signal.addEventListener("abort", onClientAbort, { once: true });
      let connectTimedOut = false;
      const connectTimer = setTimeout(() => {
        connectTimedOut = true;
        upstreamAbort.abort(new Error(`Upstream connect/header timed out after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);

      try {
        const response = await fetchImpl(upstreamSpec.url, {
          method: "POST",
          headers: upstreamSpec.headers,
          body: bodyBytes,
          signal: upstreamAbort.signal,
        });
        clearTimeout(connectTimer);
        releaseSlots();

        const attemptElapsedMs = Date.now() - attemptStartedAt;
        if (response.status === 401 && upstreamSpec.mode === "chatgpt_oauth" && !refreshedOnce) {
          signal.removeEventListener("abort", onClientAbort);
          forcedRefresh = true;
          refreshedOnce = true;
          await response.text().catch(() => {});
          logLine(`upstream 401 on attempt ${attempt + 1}, forcing OAuth refresh`);
          if (attempt === maxRetries) attempt--;
          continue;
        }

        if (!response.ok) {
          signal.removeEventListener("abort", onClientAbort);
          const errText = await response.text().catch(() => "");
          const retryable =
            [429, 500, 502, 503, 504].includes(response.status) &&
            !/usage_limit_reached|insufficient_quota/i.test(errText);
          if (retryable && attempt < maxRetries && attemptElapsedMs < fastRetryMaxMs) {
            const delay = jitteredDelayMs(attempt);
            logLine(
              `upstream ${response.status} on attempt ${attempt + 1} (${attemptElapsedMs}ms, wire=${Math.round(wireBytes / 1024)}KB), retrying in ${delay}ms`,
            );
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          const err = new Error(errText || `Upstream error (${response.status})`);
          err.status = response.status;
          err.compressedBytes = wireBytes;
          err.rawBytes = rawBytes;
          err.queueWaitMs = totalQueueWaitMs;
          err.attemptElapsedMs = attemptElapsedMs;
          throw err;
        }

        const cleanupAbort = () => {
          clearTimeout(connectTimer);
          signal.removeEventListener("abort", onClientAbort);
        };
        return { response, upstreamAbort, cleanupAbort, compressedBytes: wireBytes, rawBytes, queueWaitMs: totalQueueWaitMs };
      } catch (err) {
        clearTimeout(connectTimer);
        releaseSlots();
        signal.removeEventListener("abort", onClientAbort);
        if (signal.aborted) throw err;

        const attemptElapsedMs = Date.now() - attemptStartedAt;
        const errMsg = connectTimedOut
          ? `Upstream connect/header timed out after ${connectTimeoutMs}ms`
          : formatError(err);
        lastError = new Error(errMsg);
        if (err.status) lastError.status = err.status;
        lastError.compressedBytes = wireBytes;
        lastError.rawBytes = rawBytes;
        lastError.queueWaitMs = totalQueueWaitMs;
        lastError.attemptElapsedMs = attemptElapsedMs;

        if (!err.status && !connectTimedOut && attempt < maxRetries && attemptElapsedMs < fastRetryMaxMs) {
          const delay = jitteredDelayMs(attempt);
          logLine(
            `upstream transport error on attempt ${attempt + 1} (${attemptElapsedMs}ms, wire=${Math.round(wireBytes / 1024)}KB): ${errMsg}, retrying in ${delay}ms`,
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw lastError;
      }
    }
    throw lastError || new Error("Upstream failed after retries.");
  }

  async function handleMessages(req, res, cfg) {
    const startedAt = Date.now();
    const reqId = "msg_" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    const clientAbort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) clientAbort.abort();
    });

    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      sendAnthropicError(res, 400, "invalid_request_error", `Invalid JSON body: ${err.message}`);
      return;
    }

    const isStream = body.stream !== false;
    const requestedModel = body.model || "claude-opus-5";
    const { payload, targetModel, cacheKey, prunedReasoningCount } = anthropicToResponses(body, cfg, req.headers);
    const est = calibrator.estimate(body, targetModel, cacheKey);

    let upstream;
    try {
      upstream = await openUpstreamResponses(payload, cacheKey, cfg, clientAbort.signal);
    } catch (err) {
      if (clientAbort.signal.aborted) {
        logLine(`ABORT ${reqId} model=${requestedModel}->${targetModel} elapsed=${Date.now() - startedAt}ms`);
        return;
      }
      const mapped = classifyUpstreamError(err, est.total);
      const sizeInfo = err.compressedBytes
        ? ` wire=${Math.round(err.compressedBytes / 1024)}KB/${Math.round((err.rawBytes || 0) / 1024)}KB`
        : "";
      const qInfo = err.queueWaitMs ? ` q=${err.queueWaitMs}ms` : "";
      logLine(
        `FAIL ${reqId} model=${requestedModel}->${targetModel} status=${mapped.status} type=${mapped.type}${sizeInfo}${qInfo} elapsed=${Date.now() - startedAt}ms err=${formatError(err).slice(0, 260)}`,
      );
      sendAnthropicError(res, mapped.status, mapped.type, mapped.message);
      return;
    }

    let nextBlockIndex = 0;
    const activeBlocks = new Map();
    const finalBlocks = [];
    let hasToolUse = false;
    let stopReason = "end_turn";
    let realUsage = null;
    let firstTokenAt = null;
    let pingTimer = null;
    let streamStarted = false;

    const ensureStreamStarted = () => {
      if (!isStream || streamStarted) return;
      streamStarted = true;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });

      writeSse(res, "message_start", {
        type: "message_start",
        message: {
          id: reqId,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: est.estUncached,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: est.estCached,
            output_tokens: 1,
          },
        },
      });

      const pingMs = Math.max(100, cfg.ssePingIntervalMs || 12000);
      pingTimer = setInterval(() => {
        writeSse(res, "ping", { type: "ping" });
      }, pingMs);
    };

    const openBlock = (key, contentBlock) => {
      if (activeBlocks.has(key)) return activeBlocks.get(key);
      ensureStreamStarted();
      const index = nextBlockIndex++;
      const state = { index, type: contentBlock.type, closed: false, contentBlock, text: "", partialJson: "" };
      activeBlocks.set(key, state);
      if (isStream) {
        writeSse(res, "content_block_start", {
          type: "content_block_start",
          index,
          content_block: contentBlock,
        });
      }
      return state;
    };

    const closeBlock = (key) => {
      const state = activeBlocks.get(key);
      if (!state || state.closed) return;
      state.closed = true;
      if (isStream) {
        writeSse(res, "content_block_stop", { type: "content_block_stop", index: state.index });
      } else {
        if (state.type === "text") {
          finalBlocks.push({ type: "text", text: state.text });
        } else if (state.type === "thinking") {
          finalBlocks.push({ type: "thinking", thinking: state.text, signature: state.signature || "" });
        } else if (state.type === "redacted_thinking") {
          finalBlocks.push({ type: "redacted_thinking", data: state.data || "" });
        } else if (state.type === "tool_use") {
          let parsed = {};
          try {
            parsed = state.partialJson ? JSON.parse(state.partialJson) : {};
          } catch {}
          finalBlocks.push({ type: "tool_use", id: state.contentBlock.id, name: state.contentBlock.name, input: parsed });
        }
      }
    };

    const idleMs = Math.max(1000, cfg.upstreamIdleTimeoutMs || 180000);
    let idleTimer = null;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        upstream.upstreamAbort?.abort(new Error(`Upstream stream idle timeout after ${idleMs}ms`));
      }, idleMs);
    };
    resetIdle();

    try {
      for await (const ev of parseSseStream(upstream.response.body)) {
        resetIdle();
        if (clientAbort.signal.aborted) break;
        const t = ev.type;

        if (t === "response.output_item.added" && ev.item) {
          const item = ev.item;
          const key = item.id || `out_${ev.output_index}`;
          if (item.type === "reasoning") {
            openBlock(key, { type: "thinking", thinking: "", signature: "" });
          } else if (item.type === "function_call") {
            hasToolUse = true;
            if (!firstTokenAt) firstTokenAt = Date.now();
            const st = openBlock(key, {
              type: "tool_use",
              id: item.call_id || item.id || `call_${nextBlockIndex}`,
              name: item.name || "tool",
              input: {},
            });
            if (item.arguments) {
              st.partialJson += item.arguments;
              if (isStream) {
                writeSse(res, "content_block_delta", {
                  type: "content_block_delta",
                  index: st.index,
                  delta: { type: "input_json_delta", partial_json: item.arguments },
                });
              }
            }
          }
        } else if (t === "response.reasoning_summary_text.delta") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          const key = ev.item_id || `out_${ev.output_index}`;
          const st = openBlock(key, { type: "thinking", thinking: "", signature: "" });
          const delta = String(ev.delta ?? "");
          if (delta) {
            st.text += delta;
            if (isStream) {
              writeSse(res, "content_block_delta", {
                type: "content_block_delta",
                index: st.index,
                delta: { type: "thinking_delta", thinking: delta },
              });
            }
          }
        } else if (t === "response.output_text.delta") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          const key = `${ev.item_id || `out_${ev.output_index}`}:text:${ev.content_index ?? 0}`;
          const st = openBlock(key, { type: "text", text: "" });
          const delta = String(ev.delta ?? "");
          if (delta) {
            st.text += delta;
            if (isStream) {
              writeSse(res, "content_block_delta", {
                type: "content_block_delta",
                index: st.index,
                delta: { type: "text_delta", text: delta },
              });
            }
          }
        } else if (t === "response.function_call_arguments.delta") {
          if (!firstTokenAt) firstTokenAt = Date.now();
          const key = ev.item_id || `out_${ev.output_index}`;
          const st = activeBlocks.get(key);
          if (st && !st.closed) {
            const delta = String(ev.delta ?? "");
            if (delta) {
              st.partialJson += delta;
              if (isStream) {
                writeSse(res, "content_block_delta", {
                  type: "content_block_delta",
                  index: st.index,
                  delta: { type: "input_json_delta", partial_json: delta },
                });
              }
            }
          }
        } else if (t === "response.output_text.done") {
          const key = `${ev.item_id || `out_${ev.output_index}`}:text:${ev.content_index ?? 0}`;
          closeBlock(key);
        } else if (t === "response.output_item.done" && ev.item) {
          const item = ev.item;
          const key = item.id || `out_${ev.output_index}`;
          if (item.type === "reasoning") {
            const st = activeBlocks.get(key);
            const sig = item.encrypted_content
              ? packMeta({ id: item.id, summary: item.summary || [], encrypted_content: item.encrypted_content })
              : "";
            if (st && !st.closed) {
              if (sig) {
                st.signature = sig;
                if (isStream) {
                  writeSse(res, "content_block_delta", {
                    type: "content_block_delta",
                    index: st.index,
                    delta: { type: "signature_delta", signature: sig },
                  });
                }
              }
              closeBlock(key);
            } else if (sig && !st) {
              const rKey = `${key}:redacted`;
              const rst = openBlock(rKey, { type: "redacted_thinking", data: sig });
              rst.data = sig;
              closeBlock(rKey);
            }
          } else if (item.type === "function_call") {
            const st =
              activeBlocks.get(key) ||
              openBlock(key, {
                type: "tool_use",
                id: item.call_id || item.id || `call_${nextBlockIndex}`,
                name: item.name || "tool",
                input: {},
              });
            if (!st.partialJson && item.arguments) {
              st.partialJson = item.arguments;
              if (isStream) {
                writeSse(res, "content_block_delta", {
                  type: "content_block_delta",
                  index: st.index,
                  delta: { type: "input_json_delta", partial_json: item.arguments },
                });
              }
            }
            closeBlock(key);
          } else if (item.type === "message") {
            for (const [k, st] of activeBlocks.entries()) {
              if (k.startsWith(`${key}:text:`) && !st.closed) closeBlock(k);
            }
            if (Array.isArray(item.content)) {
              for (let ci = 0; ci < item.content.length; ci++) {
                const part = item.content[ci];
                const tk = `${key}:text:${ci}`;
                if (part?.type === "output_text" && part.text && !activeBlocks.has(tk)) {
                  const st = openBlock(tk, { type: "text", text: "" });
                  st.text = part.text;
                  if (isStream) {
                    writeSse(res, "content_block_delta", {
                      type: "content_block_delta",
                      index: st.index,
                      delta: { type: "text_delta", text: part.text },
                    });
                  }
                  closeBlock(tk);
                }
              }
            }
          }
        } else if (t === "response.completed" || t === "response.done" || t === "response.incomplete") {
          ensureStreamStarted();
          const resp = ev.response || {};
          if (t === "response.incomplete" || resp.status === "incomplete") {
            stopReason = "max_tokens";
          }
          const u = resp.usage;
          if (u) {
            const totalIn = Number(u.input_tokens || 0);
            const cached = Number(u.input_tokens_details?.cached_tokens || 0);
            const uncached = Math.max(0, totalIn - cached);
            const outTok = Number(u.output_tokens || 0);
            realUsage = {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cached,
              output_tokens: outTok,
              total_input: totalIn,
            };
            calibrator.observe(targetModel, cacheKey, est.raw, totalIn);
          }
        } else if (t === "error" || t === "response.failed") {
          const errObj = ev.error || ev.response?.error || {};
          const msg = errObj.message || "Upstream stream error";
          const streamErr = new Error(msg);
          if (errObj.code) streamErr.code = errObj.code;
          if (errObj.type) streamErr.upstreamType = errObj.type;
          throw streamErr;
        }
      }

      ensureStreamStarted();
      for (const key of activeBlocks.keys()) closeBlock(key);
      if (hasToolUse && stopReason !== "max_tokens") stopReason = "tool_use";

      const finalUsage = realUsage
        ? {
            input_tokens: realUsage.input_tokens,
            cache_creation_input_tokens: realUsage.cache_creation_input_tokens,
            cache_read_input_tokens: realUsage.cache_read_input_tokens,
            output_tokens: realUsage.output_tokens,
          }
        : {
            input_tokens: est.estUncached,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: est.estCached,
            output_tokens: Math.max(1, Math.round(nextBlockIndex * 20)),
          };

      const elapsedMs = Date.now() - startedAt;
      const ttfbMs = firstTokenAt ? firstTokenAt - startedAt : elapsedMs;
      const qInfo = upstream.queueWaitMs ? ` q=${upstream.queueWaitMs}ms` : "";
      const pruneInfo = prunedReasoningCount ? ` pruned=${prunedReasoningCount}` : "";
      logLine(
        `OK ${reqId} ${requestedModel}->${targetModel} msgs=${(body.messages || []).length} wire=${Math.round(upstream.compressedBytes / 1024)}KB/${Math.round(upstream.rawBytes / 1024)}KB${pruneInfo}${qInfo} in=${finalUsage.input_tokens}+cache=${finalUsage.cache_read_input_tokens} (est=${est.total}) out=${finalUsage.output_tokens} stop=${stopReason} ttfb=${ttfbMs}ms total=${elapsedMs}ms`,
      );

      if (isStream) {
        writeSse(res, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: finalUsage,
        });
        writeSse(res, "message_stop", { type: "message_stop" });
        res.end();
      } else {
        sendJson(res, 200, {
          id: reqId,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: finalBlocks,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: finalUsage,
        });
      }
    } catch (err) {
      if (clientAbort.signal.aborted) {
        logLine(`ABORT ${reqId} ${requestedModel}->${targetModel} during-stream elapsed=${Date.now() - startedAt}ms`);
      } else {
        const mapped = classifyUpstreamError(err, est.total);
        logLine(
          `STREAM_ERR ${reqId} ${requestedModel}->${targetModel} status=${mapped.status} type=${mapped.type} headersSent=${res.headersSent} err=${formatError(err).slice(0, 260)}`,
        );
        sendAnthropicError(res, mapped.status, mapped.type, mapped.message);
      }
    } finally {
      if (pingTimer) clearInterval(pingTimer);
      if (idleTimer) clearTimeout(idleTimer);
      upstream.cleanupAbort?.();
    }
  }

  async function handleCountTokens(req, res, cfg) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      sendAnthropicError(res, 400, "invalid_request_error", `Invalid JSON body: ${err.message}`);
      return;
    }
    const targetModel = resolveModel(body.model, cfg);
    const est = calibrator.estimate(body, targetModel, null);
    logLine(`COUNT_TOKENS model=${body.model || "?"}->${targetModel} msgs=${(body.messages || []).length} est=${est.total}`);
    sendJson(res, 200, { input_tokens: est.total });
  }

  const server = http.createServer(async (req, res) => {
    const cfg = loadConfig(opts.configPath || paths.configPath, paths.homeDir);
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (urlPath === "/health" || urlPath === "/")) {
      const apiReady = cfg.authMode === "openai_api" ? Boolean(loadApiCredentials(paths.credentialsPath)?.apiKey) : authManager.hasAnyCredentials();
      const addr = server.address();
      sendJson(res, 200, {
        ok: true,
        service: "claude-chatgpt-bridge",
        authMode: cfg.authMode || "chatgpt_oauth",
        authReady: apiReady,
        port: addr && typeof addr === "object" ? addr.port : cfg.port,
        proxy: proxyUrl || "direct",
        uptimeSec: Math.round(process.uptime()),
        upstreamConnectTimeoutMs: cfg.upstreamConnectTimeoutMs || 120000,
        maxPreStreamRetries: cfg.maxPreStreamRetries ?? 1,
        maxConcurrentLargeUploads: cfg.maxConcurrentLargeUploads || 2,
        activeLargeUploads: uploadGate.active,
        queuedLargeUploads: uploadGate.pending,
        activeHugeUploads: hugeUploadGate.active,
        queuedHugeUploads: hugeUploadGate.pending,
        pruneOldEncryptedReasoning: cfg.pruneOldEncryptedReasoning !== false,
      });
      return;
    }

    if (!checkLocalAuth(req, cfg)) {
      sendAnthropicError(res, 401, "authentication_error", "Invalid or missing bridge authorization token.");
      return;
    }

    if (req.method === "POST" && (urlPath === "/v1/messages" || urlPath === "/messages")) {
      await handleMessages(req, res, cfg);
      return;
    }

    if (req.method === "POST" && (urlPath === "/v1/messages/count_tokens" || urlPath === "/messages/count_tokens")) {
      await handleCountTokens(req, res, cfg);
      return;
    }

    sendAnthropicError(res, 404, "not_found_error", `Unsupported endpoint: ${req.method} ${urlPath}`);
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 65000;

  return {
    server,
    paths,
    async start({ writePid = true } = {}) {
      const cfg = loadConfig(opts.configPath || paths.configPath, paths.homeDir);
      const port = opts.port !== undefined ? opts.port : cfg.port;
      const host = opts.host !== undefined ? opts.host : cfg.host;
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : port;
      if (writePid) {
        fs.mkdirSync(path.dirname(paths.pidPath), { recursive: true });
        fs.writeFileSync(paths.pidPath, String(process.pid));
      }
      logLine(
        `claude-chatgpt-bridge listening on http://${host}:${boundPort} (mode=${cfg.authMode || "chatgpt_oauth"}, proxy=${proxyUrl || "direct"}, pid=${process.pid})`,
      );
      return { host, port: boundPort };
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  const homeIdx = process.argv.indexOf("--home");
  const homeDir = homeIdx !== -1 ? process.argv[homeIdx + 1] : undefined;
  const bridge = createBridgeServer({ homeDir });
  await bridge.start({ writePid: true });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      await bridge.close();
      process.exit(0);
    });
  }
}

# claude-chatgpt-bridge

[中文文档](README.zh-CN.md)

Zero-dependency local **Anthropic Messages <-> ChatGPT Codex / OpenAI Responses** bridge designed so **Claude Code** and **Claude Desktop (`3p` / custom gateway)** keep their native harness capabilities (`Microcompact`, `Auto-Compact`, live context usage metering, `/v1/messages/count_tokens`, thinking blocks, parallel tool calls, and prompt caching) when powered by GPT models.

## One-Command Quickstart

Requires **Node.js >= 22.15.0** (Node **24+** recommended for built-in `node:sqlite` CC Switch sync).

```bash
npx github:DrPei12/claude-chatgpt-bridge
```

Or install globally:

```bash
npm install -g github:DrPei12/claude-chatgpt-bridge
ccbg
```

The interactive wizard walks you through:

1. **Upstream mode**:
   - **ChatGPT Subscription (Browser OAuth)** — opens your browser via PKCE (`http://localhost:1455/auth/callback`) or reuses existing `~/.codex/auth.json` / `~/.cc-switch/codex_oauth_auth.json`. Hits `https://chatgpt.com/backend-api/codex/responses` with `zstd` request compression.
   - **OpenAI / Compatible API Key** — masked terminal prompt with optional custom `/v1/responses` base URL, saved locally with Windows DPAPI encryption (or `0600` file permissions on macOS/Linux).
2. **Immediate client wiring**:
   - **Claude Code** (`~/.claude/settings.json`): safely merges `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, model aliases, and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=55` (creates a `.ccbg.bak` backup first).
   - **CC Switch** (`~/.cc-switch/cc-switch.db`): registers `ChatGPT (Native Bridge)` under both `claude` and `claude-desktop` and optionally activates it right away so you can switch back and forth in the CC Switch UI anytime.
   - **Claude Desktop (`3p` Gateway mode)**: keeps CC Switch proxy intact if CC Switch is active, or configures the `3p` Gateway profile directly when standalone.
3. **Background daemon & self-check**: starts the detached local service (`http://127.0.0.1:15729`), verifies `/health` and `/v1/messages/count_tokens`, and optionally installs OS logon autostart.

## Why This Bridge Instead of Basic Built-In Translators?

1. **Real usage telemetry (`Microcompact` & `Auto-Compact` work reliably)**
   Emits calibrated non-zero `input_tokens` / `cache_read_input_tokens` in `message_start` and exact OpenAI `usage` (`cached_tokens` + `output_tokens`) in `message_delta`, preventing Claude Code from recording `0` tokens and failing to trigger compaction.
2. **Calibrated `/v1/messages/count_tokens`**
   Implements `POST /v1/messages/count_tokens` with an online EMA `TokenCalibrator` that ignores opaque `redacted_thinking` ciphertext blobs so pre-turn context budgeting stays accurate.
3. **SSE keep-alive (`event: ping` every 12s)**
   Prevents `ConnectionIdle` disconnects during long `high` / `xhigh` reasoning turns.
4. **Canonical HTTP `400` context-overflow mapping**
   Defers `HTTP 200` + `message_start` until the upstream emits real output, so early `response.failed` / `context_length_exceeded` errors return canonical Anthropic HTTP `400 invalid_request_error` (`prompt is too long: X tokens > Y maximum`) — letting Claude Code immediately auto-compact instead of looping retries.
5. **Cache-preserving historical `encrypted_content` pruning**
   Prunes ancient reasoning signatures in fixed chunks (`reasoningKeepMinMessages: 40`, `reasoningPruneChunkSize: 100`) instead of sliding windows, keeping prompt prefixes byte-identical across 100-message windows for high prompt-cache hit rates while shrinking multi-megabyte uploads.
6. **Upload concurrency gates & split timeouts**
   Two-tier `UploadGate` (`uploadGate` + `hugeUploadGate`) serializes multi-megabyte compressed uploads until upstream headers arrive (streaming stays parallel), separates `upstreamConnectTimeoutMs` from `upstreamIdleTimeoutMs`, and restricts pre-stream retries to `401` refreshes or fast (`<15s`) transient resets.
7. **Reasoning-model effort clamping**
   Automatically maps `thinking.type = "disabled"` / `none` / `minimal` to `low` on reasoning-required models (`gpt-6.2-*`, `gpt-6.1-*`, `gpt-5*`, `o1`/`o3`/`o4`) so secondary/background Claude Code calls never fail with `400 unsupported_value`.

## CLI Reference

```bash
ccbg                        # Interactive setup wizard
ccbg setup                  # Same as above
ccbg login                  # Sign in with ChatGPT Subscription via browser OAuth
ccbg api-key                # Set or update OpenAI / compatible API key
ccbg start | stop | restart # Manage background bridge daemon
ccbg status                 # Inspect daemon, auth, and client wiring
ccbg doctor                 # Run health + count_tokens + config verification
ccbg apply                  # Apply bridge config to Claude Code / CC Switch / Claude Desktop
ccbg register-ccswitch      # Register provider in CC Switch (~/.cc-switch/cc-switch.db)
ccbg autostart [--remove]   # Install or remove OS logon autostart
```

Pass `--home <dir>` (or `CCBG_HOME=<dir>`) to isolate state, logs, and credentials from the default `~/.local/claude-chatgpt-bridge` directory.

## Model Routing & Compaction Tuning

Edit `~/.local/claude-chatgpt-bridge/config.json` (modeled after [`config.example.json`](config.example.json)) to customize `modelRoutes`, `defaultModel`, `proxyUrl` (`"auto"` reads env vars, Windows Registry, or macOS `scutil --proxy`), or `effortOverride`.

- **Recommended `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`**: **`55`** (around 530k–540k tokens on a 1M context window). This avoids both late-window attention degradation and large-payload proxy stalls while giving plenty of net headroom per compaction cycle.
- **API Key mode models**: when configuring API Key mode via `ccbg setup` or `ccbg api-key`, you can specify your target default model (e.g. `gpt-5.4`) directly.

## Client Scope Note

- **Claude Code CLI** works out of the box via `~/.claude/settings.json` (`ANTHROPIC_BASE_URL`).
- **Claude Desktop** supports custom gateways in `3p` / Gateway-enabled builds (or when managed through CC Switch); standard consumer builds without custom base URL support require CC Switch / gateway routing.

## Development & Tests

```bash
npm test
```

## Notice

This project is intended for local protocol interoperability using credentials authorized by the user on their own machine. Users are responsible for complying with the terms of service of their upstream model providers.

# claude-chatgpt-bridge

[English README](README.md)

零第三方依赖的本地 **Anthropic Messages <-> ChatGPT Codex / OpenAI Responses** 桥接网关。核心目标是在用 GPT 模型驱动 **Claude Code** 与 **Claude Desktop（3p / 网关模式）** 时，完整保留 Claude Code Harness 的原生能力（`Microcompact`、`Auto-Compact`、上下文用量统计、`/v1/messages/count_tokens`、`thinking` 思考块、并行工具调用与 Prompt Cache）。

## 一条命令一键启用

运行环境要求 **Node.js >= 22.15.0**（如需自动写入 CC Switch 数据库，推荐 **Node 24+** 自带 `node:sqlite`）。

```bash
npx github:DrPei12/claude-chatgpt-bridge
```

或全局安装后直接使用：

```bash
npm install -g github:DrPei12/claude-chatgpt-bridge
ccbg
```

运行后会进入交互式引导流程：

1. **选择上游接入方式**：
   - **ChatGPT 订阅（浏览器 OAuth 登录）**：拉起本地回调服务（`http://localhost:1455/auth/callback`）并打开浏览器完成授权；若本机已有 `~/.codex/auth.json` 或 `~/.cc-switch/codex_oauth_auth.json` 也可直接复用。请求走 `https://chatgpt.com/backend-api/codex/responses` 并启用 `zstd` 压缩。
   - **OpenAI / 兼容 Responses API Key**：终端掩码输入密钥并可自定义 Base URL，在 Windows 下通过 DPAPI 加密保存于本地私有目录（macOS/Linux 为 `0600` 权限文件），绝不写入仓库或打印到日志。
2. **直接生效 + CC Switch 双向联动**：
   - **Claude Code**（`~/.claude/settings.json`）：自动备份原文件（`.ccbg.bak`），写入 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、模型映射与推荐的 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=55`。
   - **CC Switch**（`~/.cc-switch/cc-switch.db`）：同时向 `claude` 和 `claude-desktop` 注册 `ChatGPT (Native Bridge)`，并可设为当前启用；之后在 CC Switch 界面中随时可见、随时可切走或切回。
   - **Claude Desktop（3p 模式）**：若已由 CC Switch 代理接管则保留其代理链接并激活对应 Provider；若独立使用则直接把 `configLibrary` Gateway 指向本地桥接。
3. **守护进程与自检**：后台拉起 `http://127.0.0.1:15729`，自动验证 `/health` 与 `/v1/messages/count_tokens`，并可选安装开机自启。

## 为什么这套桥接比常见内置转译更稳？

1. **真实用量回传，保住原生压缩与上下文条**：在 `message_start` 回传非零校准 token，在 `message_delta` 回传上游真实 `input_tokens`、`cached_tokens` 和 `output_tokens`，避免 Claude Code 误判为 `0` token 而失去 `Microcompact` / `Auto-Compact` 能力。
2. **可校准的 `/v1/messages/count_tokens`**：内置在线 EMA `TokenCalibrator`，自动忽略 `redacted_thinking` 加密密文体积对估算的干扰。
3. **每 12 秒一次 Anthropic SSE `ping`**：防止模型长思考（`high` / `xhigh`）期间客户端触发 `ConnectionIdle` 断连。
4. **超长上下文标准 HTTP `400` 还原**：延迟到收到首个有效输出事件再写 `HTTP 200`；若上游返回 `context_length_exceeded`，直接转成标准 Anthropic `400 invalid_request_error`（`prompt is too long: X tokens > Y maximum`），让 Claude Code 立即触发原生自动压缩，不再无限 `Retrying`。
5. **保缓存的历史加密推理块分块裁剪**：以固定边界（默认保留最近 40 条消息、每 100 条对齐步进）裁剪早期 `encrypted_content`，既大幅降低上传体积，又保持前缀字节完全一致以保住高命中 Prompt Cache。
6. **两级上传并发闸门与快慢分离重试**：大包排队仅限制到上游响应头返回为止，流式输出阶段完全并行；仅对 `401` 刷新或 `<15s` 的瞬断重试，避免超时放大。
7. **强推理模型 effort 自动兜底**：当 Claude Code 发起 `thinking.disabled` / `none` / `minimal` 辅助调用时，自动向后兼容钳位为 `low`，避免 `gpt-6.2-*` / `gpt-5*` / `o1`/`o3`/`o4` 返回 `400 unsupported_value`。

## 常用命令

```bash
ccbg                        # 进入一键配置向导
ccbg login                  # 浏览器 OAuth 登录 ChatGPT 订阅
ccbg api-key                # 录入或更新 OpenAI API Key
ccbg start | stop | restart # 启动 / 停止 / 重启后台桥接
ccbg doctor                 # 全面体检（Node、代理、凭据、端口、count_tokens、客户端配置）
ccbg apply                  # 将当前配置写入 Claude Code / CC Switch / Claude Desktop
ccbg register-ccswitch      # 仅注册或更新 CC Switch 记录
ccbg autostart [--remove]   # 安装或移除系统登录自启
```

## 运行测试

```bash
npm test
```

## 声明

本项目仅用于用户本人授权凭据的本地协议互通。使用者需自行遵守所接入上游模型服务商的使用条款。

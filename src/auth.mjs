import crypto from "node:crypto";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { getBridgePaths, readJsonSafe, writeJsonAtomic } from "./paths.mjs";
import { loadApiCredentials } from "./secrets.mjs";

export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const OAUTH_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function detectProxyUrl(configProxyUrl) {
  if (configProxyUrl && configProxyUrl !== "auto") return configProxyUrl;
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (envProxy) return envProxy;

  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { encoding: "utf8", timeout: 3000, windowsHide: true },
      );
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
      const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
      if (enabled && serverMatch) {
        const raw = serverMatch[1].trim();
        if (raw.includes("=")) {
          const httpsPart = raw.split(";").find((s) => s.toLowerCase().startsWith("https="));
          const httpPart = raw.split(";").find((s) => s.toLowerCase().startsWith("http="));
          const chosen = (httpsPart || httpPart || "").split("=")[1];
          if (chosen) return chosen.includes("://") ? chosen : `http://${chosen}`;
        } else if (raw) {
          return raw.includes("://") ? raw : `http://${raw}`;
        }
      }
    } catch {
      // Ignore registry lookup errors
    }
  } else if (process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 3000 });
      const httpsMatch = /HTTPSEnable\s*:\s*1[\s\S]*?HTTPSProxy\s*:\s*(\S+)[\s\S]*?HTTPSPort\s*:\s*(\d+)/.exec(out);
      if (httpsMatch) return `http://${httpsMatch[1]}:${httpsMatch[2]}`;
      const httpMatch = /HTTPEnable\s*:\s*1[\s\S]*?HTTPProxy\s*:\s*(\S+)[\s\S]*?HTTPPort\s*:\s*(\d+)/.exec(out);
      if (httpMatch) return `http://${httpMatch[1]}:${httpMatch[2]}`;
    } catch {
      // Ignore scutil lookup errors
    }
  }
  return null;
}

export function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function extractAccountId(accessToken, fallback = null) {
  const payload = decodeJwtPayload(accessToken);
  return payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id || fallback || null;
}

export function extractEmail(idToken, accessToken) {
  const idPayload = decodeJwtPayload(idToken);
  if (typeof idPayload?.email === "string") return idPayload.email;
  const accPayload = decodeJwtPayload(accessToken);
  return typeof accPayload?.[JWT_CLAIM_PATH]?.email === "string"
    ? accPayload[JWT_CLAIM_PATH].email
    : null;
}

export function tokenExpiresAtMs(accessToken) {
  const payload = decodeJwtPayload(accessToken);
  return typeof payload?.exp === "number" ? payload.exp * 1000 : 0;
}

export function openUrlInBrowser(url) {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
      return true;
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export class ChatGPTOAuthManager {
  /**
   * @param {{ homeDir?: string; tokenCachePath?: string; codexAuthPath?: string; ccSwitchOAuthPath?: string; fetchImpl?: typeof fetch; tokenUrl?: string }} [opts]
   */
  constructor(opts = {}) {
    const paths = getBridgePaths({ homeDir: opts.homeDir, userHome: opts.userHome });
    this.tokenCachePath = opts.tokenCachePath || paths.tokenCachePath;
    this.codexAuthPath = opts.codexAuthPath || paths.codexAuthPath;
    this.ccSwitchOAuthPath = opts.ccSwitchOAuthPath || paths.ccSwitchOAuthPath;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.tokenUrl = opts.tokenUrl || OAUTH_TOKEN_URL;
    this.cached = null;
    this.refreshing = null;
  }

  loadCandidates() {
    const candidates = [];

    const localCache = readJsonSafe(this.tokenCachePath);
    if (localCache?.access_token || localCache?.refresh_token) {
      candidates.push({
        source: "cache",
        access_token: localCache.access_token || null,
        refresh_token: localCache.refresh_token || null,
        account_id: extractAccountId(localCache.access_token, localCache.account_id),
        email: localCache.email || extractEmail(localCache.id_token, localCache.access_token),
        expires_at: localCache.expires_at || tokenExpiresAtMs(localCache.access_token),
      });
    }

    const codexAuth = readJsonSafe(this.codexAuthPath);
    if (codexAuth?.tokens?.access_token || codexAuth?.tokens?.refresh_token) {
      const at = codexAuth.tokens.access_token;
      candidates.push({
        source: "codex",
        access_token: at,
        refresh_token: codexAuth.tokens.refresh_token,
        account_id: extractAccountId(at, codexAuth.tokens.account_id),
        email: extractEmail(codexAuth.tokens.id_token, at),
        expires_at: tokenExpiresAtMs(at),
      });
    }

    const ccsAuth = readJsonSafe(this.ccSwitchOAuthPath);
    if (ccsAuth?.accounts) {
      const acc =
        (ccsAuth.default_account_id && ccsAuth.accounts[ccsAuth.default_account_id]) ||
        Object.values(ccsAuth.accounts)[0];
      if (acc?.refresh_token || acc?.access_token) {
        candidates.push({
          source: "ccswitch",
          access_token: acc.access_token || null,
          refresh_token: acc.refresh_token || null,
          account_id: acc.chatgpt_account_id || extractAccountId(acc.id_token, null),
          email: acc.email || extractEmail(acc.id_token, acc.access_token),
          expires_at: tokenExpiresAtMs(acc.access_token),
        });
      }
    }

    return candidates;
  }

  hasAnyCredentials() {
    return this.loadCandidates().length > 0;
  }

  async getAuth(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && this.cached && this.cached.expires_at - EXPIRY_BUFFER_MS > now) {
      return this.cached;
    }

    const candidates = this.loadCandidates();
    if (!forceRefresh) {
      const validList = candidates.filter((c) => c.access_token && c.account_id && c.expires_at - EXPIRY_BUFFER_MS > now);
      const priority = { cache: 0, codex: 1, ccswitch: 2 };
      const valid = validList.sort((a, b) => {
        const pa = priority[a.source] ?? 9;
        const pb = priority[b.source] ?? 9;
        return pa !== pb ? pa - pb : b.expires_at - a.expires_at;
      })[0];
      if (valid) {
        this.cached = valid;
        return valid;
      }
    }

    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh(candidates).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  saveOAuthEntry(tokenResponse, fallback = {}) {
    const access_token = tokenResponse.access_token;
    const refresh_token = tokenResponse.refresh_token || fallback.refresh_token;
    const id_token = tokenResponse.id_token || fallback.id_token || null;
    const expires_at =
      tokenExpiresAtMs(access_token) ||
      (typeof tokenResponse.expires_in === "number"
        ? Date.now() + tokenResponse.expires_in * 1000
        : Date.now() + 3600_000);
    const account_id = extractAccountId(access_token, fallback.account_id);
    if (!access_token || !account_id) {
      throw new Error("OAuth token response missing access_token or chatgpt_account_id.");
    }
    const email = extractEmail(id_token, access_token) || fallback.email || null;
    const entry = {
      access_token,
      refresh_token,
      account_id,
      email,
      expires_at,
      updated_at: new Date().toISOString(),
    };
    writeJsonAtomic(this.tokenCachePath, entry, 0o600);
    this.cached = { source: "cache", ...entry };
    return entry;
  }

  async doRefresh(candidates) {
    const refreshables = candidates.filter((c) => c.refresh_token);
    if (!refreshables.length) {
      throw new Error(
        "No ChatGPT OAuth credentials found. Run `ccbg login` (or `codex login`) to sign in via browser.",
      );
    }
    let lastErr = null;
    for (const cand of refreshables) {
      try {
        const res = await this.fetchImpl(this.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: cand.refresh_token,
            client_id: OAUTH_CLIENT_ID,
          }),
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`OAuth refresh (${cand.source}) failed (${res.status}): ${text.slice(0, 200)}`);
        }
        const json = await res.json();
        const entry = this.saveOAuthEntry(json, cand);

        if (cand.source === "codex") {
          const codexAuth = readJsonSafe(this.codexAuthPath);
          if (codexAuth?.tokens) {
            codexAuth.tokens.access_token = entry.access_token;
            codexAuth.tokens.refresh_token = entry.refresh_token;
            if (json.id_token) codexAuth.tokens.id_token = json.id_token;
            codexAuth.last_refresh = new Date().toISOString();
            writeJsonAtomic(this.codexAuthPath, codexAuth, 0o600);
          }
        }
        return entry;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("Failed to refresh ChatGPT OAuth token.");
  }
}

function renderOAuthPage(ok, detail) {
  const title = ok ? "ChatGPT Authorization Complete" : "Authorization Failed";
  const body = ok
    ? "Authorization succeeded and credentials were saved locally. You can close this browser tab and return to your terminal."
    : `Authorization did not complete: ${detail}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 28px 32px; max-width: 460px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
  h1 { margin: 0 0 10px; font-size: 20px; color: ${ok ? "#34d399" : "#f87171"}; }
  p { margin: 0; line-height: 1.6; color: #cbd5e1; font-size: 14px; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${body.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</p>
  </div>
</body>
</html>`;
}

/**
 * Perform PKCE browser OAuth flow against OpenAI auth and persist tokens into the bridge token cache.
 * Supports automatic loopback callback on localhost:1455 (or custom port in tests) plus optional manual URL exchange.
 */
export async function runBrowserOAuthLogin(opts = {}) {
  const port = opts.port ?? 1455;
  const authorizeUrl = opts.authorizeUrl || OAUTH_AUTHORIZE_URL;
  const tokenUrl = opts.tokenUrl || OAUTH_TOKEN_URL;
  const fetchImpl = opts.fetchImpl || fetch;
  const timeoutMs = opts.timeoutMs || 5 * 60 * 1000;
  const manager = opts.manager || new ChatGPTOAuthManager({ homeDir: opts.homeDir, fetchImpl, tokenUrl });

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");

  let server = null;
  let redirectUri = `http://localhost:${port}/auth/callback`;

  const exchangeCode = async (code, actualRedirectUri) => {
    const res = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: OAUTH_CLIENT_ID,
        code,
        code_verifier: verifier,
        redirect_uri: actualRedirectUri,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Token exchange failed (${res.status}): ${txt.slice(0, 240)}`);
    }
    const json = await res.json();
    return manager.saveOAuthEntry(json);
  };

  let settled = false;
  let resolveAuth;
  let rejectAuth;
  const waitPromise = new Promise((resolve, reject) => {
    resolveAuth = resolve;
    rejectAuth = reject;
  });

  server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", redirectUri);
      if (reqUrl.pathname !== "/auth/callback") {
        res.writeHead(404).end("Not found");
        return;
      }
      const errParam = reqUrl.searchParams.get("error");
      if (errParam) {
        const desc = reqUrl.searchParams.get("error_description") || errParam;
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(renderOAuthPage(false, desc));
        if (!settled) {
          settled = true;
          rejectAuth(new Error(`OAuth login denied: ${desc}`));
        }
        return;
      }
      const returnedState = reqUrl.searchParams.get("state");
      const code = reqUrl.searchParams.get("code");
      if (!code || returnedState !== state) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(renderOAuthPage(false, "Invalid state or missing code."));
        return;
      }
      const saved = await exchangeCode(code, redirectUri);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(renderOAuthPage(true, ""));
      if (!settled) {
        settled = true;
        resolveAuth(saved);
      }
    } catch (err) {
      res.writeHead(500, { "content-type": "text/html; charset=utf-8" }).end(renderOAuthPage(false, err.message));
      if (!settled) {
        settled = true;
        rejectAuth(err);
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        redirectUri = `http://localhost:${addr.port}/auth/callback`;
      }
      resolve();
    });
  });

  const url = new URL(authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", OAUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid profile email offline_access");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");
  url.searchParams.set("originator", "codex_cli_rs");
  url.searchParams.set("state", state);

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectAuth(new Error("OAuth browser authorization timed out."));
    }
  }, timeoutMs);
  timer.unref();

  try {
    opts.onAuthUrl?.(url.href, redirectUri);
    if (opts.openBrowser !== false) {
      openUrlInBrowser(url.href);
    }
    return await waitPromise;
  } finally {
    clearTimeout(timer);
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

/**
 * Resolve upstream URL, headers, and encoding according to active authMode ('chatgpt_oauth' or 'openai_api').
 */
export async function resolveUpstreamRequestConfig(cfg, paths, authManager, cacheKey, forceRefresh = false) {
  const mode = cfg.authMode === "openai_api" ? "openai_api" : "chatgpt_oauth";
  if (mode === "openai_api") {
    const creds = loadApiCredentials(paths.credentialsPath);
    if (!creds?.apiKey) {
      throw new Error("OpenAI API key is not configured. Run `ccbg api-key` or `ccbg setup`.");
    }
    const base = (creds.baseUrl || cfg.apiUpstreamBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const url = base.endsWith("/responses") ? base : `${base}/responses`;
    return {
      mode,
      url,
      useZstd: false,
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        accept: "text/event-stream",
        "content-type": "application/json",
      },
    };
  }

  const auth = await authManager.getAuth(forceRefresh);
  const base = (cfg.upstreamBaseUrl || "https://chatgpt.com/backend-api/codex").replace(/\/$/, "");
  const url = base.endsWith("/responses") ? base : `${base}/responses`;
  return {
    mode,
    url,
    useZstd: true,
    headers: {
      Authorization: `Bearer ${auth.access_token}`,
      "chatgpt-account-id": auth.account_id,
      "OpenAI-Beta": "responses=experimental",
      originator: "codex_cli_rs",
      "User-Agent": "codex_cli_rs/0.169.0 (Windows)",
      accept: "text/event-stream",
      "content-type": "application/json",
      "content-encoding": "zstd",
      "session-id": cacheKey,
      "x-client-request-id": cacheKey,
    },
  };
}

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const REVOCATION_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const MODELS_URL = `${RESOURCE}/models`;
const REQUEST_URLS = new Set([TOKEN_URL, DISCOVERY_URL, JWKS_URL, REVOCATION_URL, MODELS_URL]);
const DYNAMIC_CLIENT = "dynamic_agent_client";
const PLAN_SCOPES = ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];
const SCOPES = ["openid", "profile", "email", ...PLAN_SCOPES].join(" ");
const CALLBACK_PATH = "/auth/callback";
const ERRORS = {
  unavailable: "ChatGPT sign-in is unavailable in this Obsidian runtime.",
  storage: "CoDriver could not verify the local ChatGPT connection storage.",
  busy: "A ChatGPT connection action is already running. Try again when it finishes.",
  cancelled: "ChatGPT connection action cancelled.",
  timeout: "ChatGPT sign-in timed out. Start sign-in again.",
  network: "Could not connect to OpenAI. Check the connection and try again.",
  browser: "Could not open the system browser for ChatGPT sign-in.",
  callback: "ChatGPT sign-in did not return a valid connection.",
  denied: "ChatGPT sign-in was declined.",
  exchange: "OpenAI could not complete ChatGPT sign-in. Start sign-in again.",
  identity: "CoDriver could not verify the ChatGPT account.",
  account: "Select or reconnect the intended ChatGPT account.",
  consent: "Enable ChatGPT plan usage before loading models.",
  ineligible: "ChatGPT plan usage is unavailable for this account or workspace.",
  refresh: "Could not renew ChatGPT access. Try again or sign in again.",
  catalog: "Could not load ChatGPT plan models.",
  model: "This model is unavailable for the connected ChatGPT account. Reload models and choose an available model.",
  effort: "The selected reasoning effort is unavailable for this ChatGPT model.",
  "text-only": "This ChatGPT plan request contains unsupported content or an unsupported operation.",
  "image-format": "ChatGPT plan can send PNG, JPEG, WebP, and still GIF attachments. Remove the unsupported image or choose another provider.",
  "image-request": "OpenAI rejected the request with images. Check that the selected model accepts them and review the attachment size and format.",
  "tool-schema": "A selected tool has a schema that cannot be sent through ChatGPT plan chat.",
  "tool-rejected": "OpenAI rejected the request with tools for this ChatGPT model.",
  "tool-output": "OpenAI returned an invalid or unrecognized tool call. No calls from that response were executed.",
  "tool-context": "The ChatGPT tool continuation is no longer valid. Review any completed tool actions and send a new request.",
  "internet-changed": "Internet access or the ChatGPT connection changed. Try again with the current settings.",
  "internet-policy": "OpenAI did not allow this request with Internet access for the selected account or workspace.",
  "internet-rejected": "OpenAI rejected this request with Internet access. Check whether the selected model and account support web search.",
  "internet-answer-missing": "OpenAI completed the web request without a usable final answer.",
  "internet-answer-limit": "OpenAI's web answer exceeded the supported response size.",
  "usage-unavailable": "OpenAI could not check ChatGPT plan usage. Try again later.",
  generation: "OpenAI could not generate a ChatGPT plan response.",
  incomplete: "OpenAI did not complete the ChatGPT plan response.",
  "stream-timeout": "The ChatGPT plan response timed out.",
  limit: "ChatGPT plan usage is currently limited. See your ChatGPT usage settings."
};

class ChatGptConnectionError extends Error {
  constructor(code) {
    super(ERRORS[code] || ERRORS.network);
    this.name = "ChatGptConnectionError";
    this.code = code;
  }
}

function assertActive(signal) {
  if (signal?.aborted) throw new ChatGptConnectionError("cancelled");
}

function canUseDesktopOAuth() {
  try {
    return typeof require("http").createServer === "function" && typeof require("https").request === "function" &&
      typeof require("crypto").createPublicKey === "function" && typeof require("crypto").randomUUID === "function";
  } catch { return false; }
}

function newAttempt() {
  const crypto = require("crypto");
  const verifier = crypto.randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    state: crypto.randomBytes(32).toString("base64url"),
    nonce: crypto.randomBytes(32).toString("base64url")
  };
}

function buildAuthorizeUrl({ account, hostId, attempt, redirectUri, reconsent }) {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: account?.clientId ?? DYNAMIC_CLIENT,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: "S256",
    code_challenge: attempt.challenge
  });
  if (!account) url.searchParams.set("agent_name_hint", "CoDriver");
  if (account?.email) url.searchParams.set("login_hint", account.email);
  if (reconsent) url.searchParams.set("prompt", "consent");
  return url.href;
}

function listenForAuthorization(state, signal) {
  assertActive(signal);
  const http = require("http");
  const { timingSafeEqual } = require("crypto");
  return new Promise((ready, fail) => {
    let complete;
    let reject;
    const result = new Promise((resolve, rejectResult) => { complete = resolve; reject = rejectResult; });
    result.catch(() => {});
    let base;
    let finished = false;
    const server = http.createServer({ headersTimeout: 5000, requestTimeout: 5000, maxHeaderSize: 8192 }, (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.setHeader("Content-Security-Policy", "default-src 'none'");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Connection", "close");
      try {
        if (!base || finished || request.method !== "GET" || request.headers.host !== base.host || request.url.length > 8192) throw new Error();
        const url = new URL(request.url, base);
        if (url.origin !== base.origin || url.pathname !== CALLBACK_PATH || url.hash) throw new Error();
        const keys = [...url.searchParams.keys()];
        const received = Buffer.from(url.searchParams.get("state") ?? "");
        const expected = Buffer.from(state);
        if (new Set(keys).size !== keys.length || received.length !== expected.length || !timingSafeEqual(received, expected)) throw new Error();
        const issuer = url.searchParams.get("iss");
        if (issuer !== null && issuer !== ISSUER) throw new Error();
        const error = url.searchParams.get("error");
        const code = url.searchParams.get("code");
        const clientId = url.searchParams.get("client_id");
        if (error !== null || !isCredential(code, 4096) || (clientId !== null && !isClientId(clientId))) {
          response.statusCode = 400;
          response.end("Authorization did not complete. Return to Obsidian.");
          finish(new ChatGptConnectionError(error === "access_denied" ? "denied" : "callback"));
          return;
        }
        response.end("Authorization received. Return to Obsidian.");
        finish(null, { code, clientId });
      } catch {
        response.statusCode = 400;
        response.end("Invalid authorization callback.");
      }
    });
    const abort = () => finish(new ChatGptConnectionError("cancelled"), null, true);
    const timer = setTimeout(() => finish(new ChatGptConnectionError("timeout"), null, true), 300000);
    function finish(error, value, force = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      server.close();
      if (force) server.closeAllConnections?.();
      if (error) {
        if (!base) fail(error);
        reject(error);
      } else complete(value);
    }
    server.maxConnections = 16;
    server.setTimeout(5000, (socket) => socket.destroy());
    server.on("error", () => finish(new ChatGptConnectionError("callback"), null, true));
    signal?.addEventListener("abort", abort, { once: true });
    server.listen(0, "127.0.0.1", () => {
      if (finished) { server.close(); return; }
      base = new URL(`http://127.0.0.1:${server.address().port}`);
      ready({ redirectUri: new URL(CALLBACK_PATH, base).href, result, close: abort });
    });
  });
}

function requestOpenAi(url, { body, accessToken, signal } = {}) {
  assertActive(signal);
  if (!REQUEST_URLS.has(url)) throw new ChatGptConnectionError("network");
  const https = require("https");
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ChatGptConnectionError(signal?.aborted ? "cancelled" : "network"));
    const payload = body ? new URLSearchParams(body).toString() : undefined;
    const outgoing = https.request(url, {
      method: payload ? "POST" : "GET",
      signal,
      headers: {
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(payload) } : {}),
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
      }
    }, (response) => {
      const status = response.statusCode;
      if (status >= 300 && status < 400) { response.destroy(); fail(); return; }
      const chunks = [];
      let length = 0;
      response.on("data", (chunk) => {
        length += chunk.length;
        if (length > 1024 * 1024) { outgoing.destroy(); fail(); return; }
        chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* An empty revocation response is valid. */ }
        resolve({ status, json });
      });
    });
    const deadline = setTimeout(() => { outgoing.destroy(); fail(); }, 20000);
    outgoing.on("close", () => clearTimeout(deadline));
    outgoing.on("error", fail);
    outgoing.end(payload);
  });
}

function isClientId(value) { return typeof value === "string" && /^oaiapp_[A-Za-z0-9_-]{1,200}$/.test(value); }

function isCredential(value, limit = 32768) {
  return typeof value === "string" && value.length <= limit && /^[\x21-\x7e]+$/.test(value);
}

function isIdentityLabel(value, limit) {
  return typeof value === "string" && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value);
}

function verifyIdentity(token, jwks, clientId, nonce, now, accessToken) {
  try {
    if (!isCredential(token) || !Array.isArray(jwks?.keys)) throw new Error();
    const segments = token.split(".");
    if (segments.length !== 3 || segments.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) throw new Error();
    const [head, payload, signature] = segments;
    const header = JSON.parse(Buffer.from(head, "base64url"));
    if (header.alg !== "RS256" || !isCredential(header.kid, 200) || header.crit !== undefined) throw new Error();
    const keys = jwks.keys.filter((key) => key?.kid === header.kid);
    if (keys.length !== 1) throw new Error();
    const key = keys[0];
    if (key.kty !== "RSA" || (key.alg && key.alg !== "RS256") || (key.use && key.use !== "sig")) throw new Error();
    const crypto = require("crypto");
    const publicKey = crypto.createPublicKey({ key, format: "jwk" });
    if (!crypto.verify("RSA-SHA256", Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(signature, "base64url"))) throw new Error();
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== ISSUER || !audiences.includes(clientId) ||
      ((audiences.length !== 1 || claims.azp !== undefined) && claims.azp !== clientId) ||
      claims.nonce !== nonce || !Number.isInteger(claims.exp) || claims.exp <= now ||
      !Number.isInteger(claims.iat) || claims.iat < 1 || claims.iat > now + 60 || claims.iat >= claims.exp ||
      (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf > now + 60)) ||
      !isCredential(claims.sub, 255)) throw new Error();
    if (claims.at_hash !== undefined && (!isCredential(accessToken) || claims.at_hash !==
      crypto.createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url"))) throw new Error();
    const email = claims.email_verified === true && isIdentityLabel(claims.email, 254) ? claims.email : "";
    return { subject: claims.sub, email };
  } catch { throw new ChatGptConnectionError("identity"); }
}

function parsePlanGrant(data, now) {
  const scopes = typeof data?.scope === "string" && data.scope.length <= 1024 ? new Set(data.scope.split(/\s+/)) : new Set();
  if (!PLAN_SCOPES.every((scope) => scopes.has(scope))) {
    return { mode: "identity", ...(isCredential(data?.refresh_token) ? { refreshToken: data.refresh_token } : {}) };
  }
  if (!isCredential(data.access_token) || !isCredential(data.refresh_token) ||
    typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer" ||
    !Number.isInteger(data.expires_in) || data.expires_in < 1 || data.expires_in > 86400) throw new ChatGptConnectionError("exchange");
  return { mode: "plan", accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: now + data.expires_in };
}

module.exports = {
  ChatGptConnectionError, assertActive, canUseDesktopOAuth, newAttempt, buildAuthorizeUrl, listenForAuthorization,
  requestOpenAi, verifyIdentity, isCredential, isClientId, isIdentityLabel, parsePlanGrant,
  ISSUER, RESOURCE, TOKEN_URL, DISCOVERY_URL, JWKS_URL, REVOCATION_URL, MODELS_URL
};

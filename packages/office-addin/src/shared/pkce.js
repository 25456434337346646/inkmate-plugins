// RFC 7636 S256 PKCE 公开客户端授权工具（零依赖，兼容浏览器 Web Crypto 与 Node 20+）。

export const DEFAULT_OFFICE_ADDIN_SCOPES = Object.freeze([
  "profile:read",
  "spaces:read",
  "catalogs:read",
  "questions:read",
  "questions:write",
  "papers:export",
]);

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generatePkcePair() {
  const random = new Uint8Array(32);
  const stateBytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(random);
  globalThis.crypto.getRandomValues(stateBytes);
  const verifier = bytesToBase64Url(random);
  const state = bytesToBase64Url(stateBytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = bytesToBase64Url(new Uint8Array(digest));
  return { verifier, challenge, state };
}

export function buildAuthorizeUrl({
  baseUrl,
  clientId,
  redirectUri,
  scopes = DEFAULT_OFFICE_ADDIN_SCOPES,
  codeChallenge,
  state,
}) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("请填写同砚服务地址");
  if (!clientId) throw new Error("请填写公开 OAuth 客户端 ID（qbk_...）");
  if (!redirectUri) throw new Error("请填写 OAuth 回调地址");
  const url = new URL(`${base}/api/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", String(clientId).trim());
  url.searchParams.set("redirect_uri", String(redirectUri).trim());
  url.searchParams.set("scope", Array.from(scopes).join(" "));
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.toString();
}

export function parseAuthorizationCallback(input) {
  const raw = String(input || "").trim();
  if (!raw) return { code: "", state: "", error: "", errorDescription: "" };
  try {
    const url = raw.includes("://") ? new URL(raw) : new URL(`https://callback.local/?${raw.replace(/^\?/, "")}`);
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const error = url.searchParams.get("error") || "";
    const errorDescription = url.searchParams.get("error_description") || "";
    if (code || error) {
      return { code, state, error, errorDescription };
    }
  } catch {
    // 非 URL 时视为直接粘贴的授权码
  }
  return { code: raw, state: "", error: "", errorDescription: "" };
}

export async function exchangeAuthorizationCode({
  baseUrl,
  clientId,
  code,
  redirectUri,
  codeVerifier,
  fetchImpl,
}) {
  const fn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: String(clientId || "").trim(),
    code: String(code || "").trim(),
    redirect_uri: String(redirectUri || "").trim(),
    code_verifier: String(codeVerifier || "").trim(),
  });
  const response = await fn(`${base}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    throw new Error(String(data.error_description || data.error || `授权码换取令牌失败（HTTP ${response.status}）`));
  }
  return data;
}

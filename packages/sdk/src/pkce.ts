// RFC 7636 S256 PKCE 公开客户端授权助手（同时兼容浏览器 Web Crypto 与 Node 20+）。

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string; state: string }> {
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

export function buildAuthorizeUrl(input: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  codeChallenge: string;
  state: string;
}): string {
  const base = input.baseUrl.replace(/\/+$/, "");
  const url = new URL(`${base}/api/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes.join(" "));
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  return url.toString();
}

export async function exchangePublicAuthorizationCode(input: {
  baseUrl: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetchImpl?: typeof fetch;
}): Promise<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }> {
  const fn = input.fetchImpl ?? globalThis.fetch;
  const base = input.baseUrl.replace(/\/+$/, "");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  const response = await fn(`${base}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(String(data.error_description || data.error || `授权码换取令牌失败（HTTP ${response.status}）`));
  }
  return data as { access_token: string; refresh_token?: string; expires_in: number; scope: string };
}

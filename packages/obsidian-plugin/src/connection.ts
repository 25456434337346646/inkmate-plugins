// 同砚连接管理：支持个人访问令牌（PAT tku_）、OAuth2 PKCE（obsidian://inkmate-callback）与 Electron 桌面端 local-bridge.json 本机直连。

import type { FetchLike } from "./api-client.js";
import type { ObsidianProtocolData } from "./obsidian-types.js";
import type { ConnectionMode, DesktopBridgeInfo, ResolvedConnection } from "./types.js";

export const INKMATE_OBSIDIAN_PROTOCOL_ACTION = "inkmate-callback";
export const INKMATE_OBSIDIAN_REDIRECT_URI = `obsidian://${INKMATE_OBSIDIAN_PROTOCOL_ACTION}`;

export const DEFAULT_OBSIDIAN_OAUTH_SCOPES: readonly string[] = [
  "profile:read",
  "spaces:read",
  "catalogs:read",
  "questions:read",
  "questions:write",
  "knowledge:read",
  "knowledge:write",
];

interface NodeFsHelpers {
  existsSync(filePath: string): boolean;
  readFileSync(filePath: string, encoding: "utf8"): string;
  homedir(): string;
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  platform: string;
  env: Record<string, string | undefined>;
}

function tryLoadNodeHelpers(): NodeFsHelpers | null {
  try {
    const proc = (globalThis as unknown as {
      process?: {
        platform?: string;
        env?: Record<string, string | undefined>;
        getBuiltinModule?: (name: string) => unknown;
      };
    }).process;

    let fsMod: { existsSync?: unknown; readFileSync?: unknown } | undefined;
    let osMod: { homedir?: unknown } | undefined;
    let pathMod: { resolve?: unknown; join?: unknown } | undefined;

    if (proc && typeof proc.getBuiltinModule === "function") {
      fsMod = proc.getBuiltinModule("node:fs") as typeof fsMod;
      osMod = proc.getBuiltinModule("node:os") as typeof osMod;
      pathMod = proc.getBuiltinModule("node:path") as typeof pathMod;
    }

    if (!fsMod || !osMod || !pathMod) {
      const localRequire =
        typeof (globalThis as unknown as { window?: { require?: (id: string) => unknown } }).window?.require ===
        "function"
          ? (globalThis as unknown as { window: { require: (id: string) => unknown } }).window.require
          : typeof (globalThis as unknown as { require?: (id: string) => unknown }).require === "function"
            ? (globalThis as unknown as { require: (id: string) => unknown }).require
            : typeof require === "function"
              ? require
              : undefined;
      if (typeof localRequire === "function") {
        fsMod = localRequire("fs") as typeof fsMod;
        osMod = localRequire("os") as typeof osMod;
        pathMod = localRequire("path") as typeof pathMod;
      }
    }

    if (
      fsMod &&
      osMod &&
      pathMod &&
      typeof fsMod.existsSync === "function" &&
      typeof fsMod.readFileSync === "function" &&
      typeof osMod.homedir === "function" &&
      typeof pathMod.resolve === "function" &&
      typeof pathMod.join === "function"
    ) {
      return {
        existsSync: fsMod.existsSync as NodeFsHelpers["existsSync"],
        readFileSync: fsMod.readFileSync as NodeFsHelpers["readFileSync"],
        homedir: osMod.homedir as NodeFsHelpers["homedir"],
        resolve: pathMod.resolve as NodeFsHelpers["resolve"],
        join: pathMod.join as NodeFsHelpers["join"],
        platform: proc?.platform ?? "linux",
        env: proc?.env ?? {},
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 列出桌面端同砚可能存放 `local-bridge.json` 的候选路径。
 */
export function getDesktopBridgeCandidatePaths(options: {
  bridgeFile?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  homedir?: string;
} = {}): string[] {
  const node = tryLoadNodeHelpers();
  if (!node && !options.bridgeFile) return [];

  const join = node ? node.join : (...parts: string[]) => parts.join("/");
  const resolve = node ? node.resolve : (p: string) => p;

  if (options.bridgeFile?.trim()) {
    return [resolve(options.bridgeFile.trim())];
  }

  const env = options.env ?? node?.env ?? {};
  const platform = options.platform ?? node?.platform ?? "linux";
  const home = options.homedir ?? node?.homedir() ?? "";

  const dirs: string[] = [];
  const explicit = env.TIKU_DATA_DIR?.trim() || env.SJEP_DATA_DIR?.trim();
  if (explicit) dirs.push(resolve(explicit));

  if (platform === "darwin") {
    dirs.push(join(home, "Library", "Application Support", "题库", "data"));
    dirs.push(join(home, "Library", "Application Support", "SJEP题库", "data"));
  } else if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    dirs.push(join(appData, "题库", "data"));
    dirs.push(join(appData, "SJEP题库", "data"));
  } else {
    const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
    dirs.push(join(xdg, "题库", "data"));
    dirs.push(join(xdg, "SJEP题库", "data"));
  }

  return dirs.map((dir) => join(dir, "local-bridge.json"));
}

/**
 * 在 Obsidian 桌面端（Electron / Node）自动探测同砚桌面版 `local-bridge.json`。
 * 在移动端或无本机文件系统权限时安全返回 `null`。
 */
export function discoverDesktopBridge(options: {
  bridgeFile?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
} = {}): DesktopBridgeInfo | null {
  const node = tryLoadNodeHelpers();
  if (!node) return null;

  const candidates = getDesktopBridgeCandidatePaths({
    bridgeFile: options.bridgeFile,
    env: options.env ?? node.env,
    platform: options.platform ?? node.platform,
    homedir: node.homedir(),
  });

  for (const file of candidates) {
    try {
      if (!node.existsSync(file)) continue;
      const parsed = JSON.parse(node.readFileSync(file, "utf8")) as Partial<DesktopBridgeInfo>;
      if (
        typeof parsed.api_base === "string" &&
        parsed.api_base.startsWith("http://127.0.0.1:") &&
        typeof parsed.token === "string" &&
        parsed.token.length >= 16 &&
        typeof parsed.port === "number"
      ) {
        return {
          version: parsed.version ?? 1,
          pid: parsed.pid ?? 0,
          port: parsed.port,
          api_base: parsed.api_base.replace(/\/+$/, ""),
          token: parsed.token,
          started_at: parsed.started_at ?? "",
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

// ---------------- RFC 7636 OAuth2 PKCE + Obsidian URI Protocol ----------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === "function"
      ? btoa(binary)
      : (globalThis as unknown as { Buffer: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer.from(
          bytes,
        ).toString("base64");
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

export function buildOAuthAuthorizeUrl(input: {
  baseUrl: string;
  clientId: string;
  redirectUri?: string;
  scopes?: readonly string[];
  codeChallenge: string;
  state: string;
}): string {
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const url = new URL(`${base}/api/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId.trim());
  url.searchParams.set("redirect_uri", input.redirectUri ?? INKMATE_OBSIDIAN_REDIRECT_URI);
  url.searchParams.set("scope", (input.scopes ?? DEFAULT_OBSIDIAN_OAUTH_SCOPES).join(" "));
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  return url.toString();
}

export async function exchangeOAuthCode(input: {
  baseUrl: string;
  clientId: string;
  code: string;
  redirectUri?: string;
  codeVerifier: string;
  fetchImpl?: FetchLike;
}): Promise<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }> {
  const fetchFn: FetchLike =
    input.fetchImpl ??
    ((url, init) => globalThis.fetch(url, init) as Promise<{
      ok: boolean;
      status: number;
      headers: { get(name: string): string | null };
      text(): Promise<string>;
    }>);
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId.trim(),
    code: input.code,
    redirect_uri: input.redirectUri ?? INKMATE_OBSIDIAN_REDIRECT_URI,
    code_verifier: input.codeVerifier,
  });

  const response = await fetchFn(`${base}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { error_description: text };
    }
  }
  if (!response.ok || typeof data.access_token !== "string") {
    throw new Error(String(data.error_description || data.error || `OAuth2 令牌交换失败（HTTP ${response.status}）`));
  }
  return {
    access_token: data.access_token,
    refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    expires_in: typeof data.expires_in === "number" ? data.expires_in : 3600,
    scope: typeof data.scope === "string" ? data.scope : "",
  };
}

export interface PendingOAuthSession {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  verifier: string;
  state: string;
  createdAt: number;
}

export interface OAuthCallbackResult {
  baseUrl: string;
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope: string;
}

/**
 * 协调 Obsidian `registerObsidianProtocolHandler("inkmate-callback", ...)` 的 PKCE 登录会话。
 */
export class OAuthFlowCoordinator {
  private pending: PendingOAuthSession | null = null;
  private readonly ttlMs: number;

  constructor(ttlMs = 10 * 60_000) {
    this.ttlMs = ttlMs;
  }

  getPendingSession(): PendingOAuthSession | null {
    return this.pending;
  }

  clear(): void {
    this.pending = null;
  }

  async startLogin(input: {
    baseUrl: string;
    clientId: string;
    scopes?: readonly string[];
    redirectUri?: string;
  }): Promise<{ authorizeUrl: string; state: string; redirectUri: string }> {
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
    const clientId = input.clientId.trim();
    if (!baseUrl) throw new Error("请先填写同砚服务地址（Base URL）");
    if (!clientId) throw new Error("请先填写 OAuth2 公开客户端 ID（Client ID）");

    const redirectUri = input.redirectUri ?? INKMATE_OBSIDIAN_REDIRECT_URI;
    const pkce = await generatePkcePair();
    this.pending = {
      baseUrl,
      clientId,
      redirectUri,
      verifier: pkce.verifier,
      state: pkce.state,
      createdAt: Date.now(),
    };
    const authorizeUrl = buildOAuthAuthorizeUrl({
      baseUrl,
      clientId,
      redirectUri,
      scopes: input.scopes ?? DEFAULT_OBSIDIAN_OAUTH_SCOPES,
      codeChallenge: pkce.challenge,
      state: pkce.state,
    });
    return { authorizeUrl, state: pkce.state, redirectUri };
  }

  async handleProtocolCallback(
    params: ObsidianProtocolData,
    options: { fetchImpl?: FetchLike } = {},
  ): Promise<OAuthCallbackResult> {
    if (params.error) {
      this.pending = null;
      throw new Error(`同砚 OAuth2 授权被拒绝或失败：${params.error_description || params.error}`);
    }
    const session = this.pending;
    if (!session) {
      throw new Error("未检测到进行中的 OAuth2 登录会话，请从同砚设置页重新发起登录");
    }
    if (Date.now() - session.createdAt > this.ttlMs) {
      this.pending = null;
      throw new Error("OAuth2 登录会话已超时，请重新发起登录");
    }
    const code = (params.code ?? "").trim();
    const state = (params.state ?? "").trim();
    if (!code) {
      throw new Error("回调参数缺少授权码 code");
    }
    if (!state || state !== session.state) {
      this.pending = null;
      throw new Error("OAuth2 state 校验失败，已终止本次回调以防止 CSRF 攻击");
    }

    this.pending = null;
    const tokenRes = await exchangeOAuthCode({
      baseUrl: session.baseUrl,
      clientId: session.clientId,
      code,
      redirectUri: session.redirectUri,
      codeVerifier: session.verifier,
      fetchImpl: options.fetchImpl,
    });

    return {
      baseUrl: session.baseUrl,
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      expiresIn: tokenRes.expires_in,
      scope: tokenRes.scope,
    };
  }
}

export interface ConnectionSettingsInput {
  connectionMode: ConnectionMode;
  baseUrl: string;
  patToken: string;
  oauthAccessToken: string;
  desktopBridgePath: string;
}

/**
 * 解析当前生效的同砚连接配置（支持自动检测桌面端桥接、Web PAT 与 OAuth2 PKCE）。
 */
export function resolveConnection(
  settings: ConnectionSettingsInput,
  options: {
    discoverBridge?: (opts?: { bridgeFile?: string }) => DesktopBridgeInfo | null;
  } = {},
): ResolvedConnection | null {
  const detect = options.discoverBridge ?? discoverDesktopBridge;
  const baseUrl = settings.baseUrl.trim().replace(/\/+$/, "");
  const pat = settings.patToken.trim();
  const oauth = settings.oauthAccessToken.trim();

  if (settings.connectionMode === "desktop-bridge") {
    const bridge = detect({ bridgeFile: settings.desktopBridgePath.trim() || undefined });
    if (!bridge) return null;
    return {
      mode: "desktop-bridge",
      baseUrl: bridge.api_base,
      token: bridge.token,
      bridgePort: bridge.port,
    };
  }

  if (settings.connectionMode === "oauth") {
    if (!baseUrl || !oauth) return null;
    return { mode: "oauth", baseUrl, token: oauth };
  }

  if (settings.connectionMode === "pat") {
    if (!baseUrl || !pat) return null;
    return { mode: "pat", baseUrl, token: pat };
  }

  // auto：优先探测同砚桌面端本机桥接，其次 OAuth2 令牌，再次 PAT
  const bridge = detect({ bridgeFile: settings.desktopBridgePath.trim() || undefined });
  if (bridge) {
    return {
      mode: "desktop-bridge",
      baseUrl: bridge.api_base,
      token: bridge.token,
      bridgePort: bridge.port,
    };
  }
  if (baseUrl && oauth) {
    return { mode: "oauth", baseUrl, token: oauth };
  }
  if (baseUrl && pat) {
    return { mode: "pat", baseUrl, token: pat };
  }
  return null;
}

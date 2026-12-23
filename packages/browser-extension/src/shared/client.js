// 零依赖浏览器安全同砚 Open API v1 客户端 + S256 PKCE 公开授权助手。

export const DEFAULT_OAUTH_SCOPES = Object.freeze([
  "profile:read",
  "spaces:read",
  "catalogs:read",
  "catalogs:write",
  "questions:read",
  "questions:write",
  "images:write",
  "ai:ocr",
  "practice:read",
  "practice:write",
]);

export const QUESTION_TYPES = Object.freeze([
  { value: "single", label: "单选题" },
  { value: "multiple", label: "多选题" },
  { value: "judge", label: "判断题" },
  { value: "blank", label: "填空题" },
  { value: "proof", label: "证明题" },
  { value: "calc", label: "计算题" },
  { value: "answer", label: "解答题" },
]);

const VALID_QUESTION_TYPE_SET = new Set(QUESTION_TYPES.map((t) => t.value));

const ERROR_CODE_MESSAGES = Object.freeze({
  invalid_token: "令牌无效、已过期或已吊销，请重新生成 PAT 或重新登录同砚",
  insufficient_scope: "当前令牌缺少该操作所需权限，请在同砚个人中心勾选对应权限后重新生成",
  rate_limited: "请求过于频繁或已达今日配额，请稍后再试",
  not_found: "目标空间、目录或题目不存在，或当前账号无权访问",
  readonly_space: "目标空间为只读或公开空间，无法写入",
  insufficient_credits: "同砚账号点数不足，请前往同砚充值或在扩展中切换为「自带第三方 API」",
  invalid_request: "请求参数不完整或格式有误",
  invalid_image: "图片格式不受支持或体积超出限制",
  payload_too_large: "上传图片体积超出服务端限制",
});

export class InkmateApiError extends Error {
  constructor({ status, code, message, scope, retryAfter }) {
    const fallback = ERROR_CODE_MESSAGES[code] ?? `请求失败（HTTP ${status}）`;
    super(message || fallback);
    this.name = "InkmateApiError";
    this.status = status;
    this.code = code || "request_failed";
    this.scope = scope;
    this.retryAfter = retryAfter;
  }
}

export function normalizeQuestionType(raw, optionsCount = 0) {
  const s = String(raw || "").trim().toLowerCase();
  if (VALID_QUESTION_TYPE_SET.has(s)) return s;
  if (s === "choice" || s === "single_choice" || s === "mcq" || s === "单选" || s === "单选题") {
    return "single";
  }
  if (s === "multi" || s === "multiple_choice" || s === "多选" || s === "多选题") {
    return "multiple";
  }
  if (s === "true_false" || s === "boolean" || s === "判断" || s === "判断题") {
    return "judge";
  }
  if (s === "fill" || s === "fill_blank" || s === "填空" || s === "填空题") {
    return "blank";
  }
  if (s === "证明" || s === "证明题") return "proof";
  if (s === "计算" || s === "计算题") return "calc";
  if (optionsCount >= 2) return "single";
  return "answer";
}

export function normalizeOptionText(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^(?:[（(]?[A-Ha-h][）)]|[A-Ha-h][\.．、:：])\s*/, "")
    .replace(/\r?\n+/g, " ")
    .trim();
}

export function normalizeDifficulty(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return 3;
  return Math.max(1, Math.min(5, n));
}

export function normalizeCloudOcrDraft(ocrResult) {
  const creditsSpent = Number(ocrResult?.credits_spent ?? 0);
  const rawQuestions =
    Array.isArray(ocrResult?.questions) && ocrResult.questions.length > 0
      ? ocrResult.questions
      : [ocrResult || {}];

  const drafts = rawQuestions.map((q) => {
    const options = Array.isArray(q?.options)
      ? q.options.map(normalizeOptionText).filter(Boolean)
      : [];
    const knowledge = Array.isArray(q?.knowledge)
      ? q.knowledge.map((k) => String(k || "").trim()).filter(Boolean)
      : [];
    return {
      type: normalizeQuestionType(q?.type, options.length),
      type_label: typeof q?.type_label === "string" ? q.type_label.trim() : "",
      stem: typeof q?.stem === "string" ? q.stem.trim() : "",
      options,
      answer: typeof q?.answer === "string" ? q.answer.trim() : "",
      analysis: typeof q?.analysis === "string" ? q.analysis.trim() : "",
      difficulty: normalizeDifficulty(q?.difficulty),
      knowledge,
    };
  });

  return {
    draft: drafts[0],
    drafts,
    creditsSpent: Number.isFinite(creditsSpent) ? creditsSpent : 0,
  };
}

export function flattenCatalogTree(nodes, pinnedIds = [], depth = 0, parentPath = "") {
  const pinnedSet = new Set(Array.isArray(pinnedIds) ? pinnedIds.map(Number) : []);
  const out = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const fullPath = parentPath ? `${parentPath} / ${node.name}` : node.name;
    out.push({
      id: Number(node.id),
      name: String(node.name || ""),
      depth,
      path: fullPath,
      questionCount: Number(node.question_count ?? 0),
      pinned: pinnedSet.has(Number(node.id)),
    });
    if (Array.isArray(node.children) && node.children.length > 0) {
      out.push(...flattenCatalogTree(node.children, pinnedIds, depth + 1, fullPath));
    }
  }
  return out;
}

export class InkmateOpenClient {
  constructor({ baseUrl, token, fetchImpl, timeoutMs = 45_000 }) {
    this.baseUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
    this.token = String(token || "").trim();
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = timeoutMs;
    if (!this.baseUrl) {
      throw new Error("未配置同砚服务地址（Base URL）");
    }
    if (!this.token) {
      throw new Error("未配置同砚访问令牌，请先在设置页配置 PAT、PKCE 登录或桌面桥接令牌");
    }
  }

  async requestJson(method, path, { query, body } = {}) {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = {
        Authorization: `Bearer ${this.token}`,
      };
      let payload;
      if (body instanceof FormData) {
        payload = body;
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }

      const response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });

      const text = await response.text();
      let parsed = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error_description: text };
        }
      }

      if (!response.ok) {
        const retryHeader = response.headers.get("retry-after");
        throw new InkmateApiError({
          status: response.status,
          code: String(parsed.error ?? "request_failed"),
          message:
            typeof parsed.error_description === "string"
              ? parsed.error_description
              : typeof parsed.message === "string"
                ? parsed.message
                : undefined,
          scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
          retryAfter: retryHeader ? Number(retryHeader) : undefined,
        });
      }
      return parsed;
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(`同砚接口请求超时（>${Math.round(this.timeoutMs / 1000)}s），请检查网络或服务地址`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  getMe() {
    return this.requestJson("GET", "/api/open/v1/me");
  }

  listSpaces() {
    return this.requestJson("GET", "/api/open/v1/spaces");
  }

  getCatalogTree({ space_id, module = "question" } = {}) {
    return this.requestJson("GET", "/api/open/v1/catalogs", {
      query: { space_id, module },
    });
  }

  createCatalog({ space_id, name, parent_id = null, module = "question" }) {
    return this.requestJson("POST", "/api/open/v1/catalogs", {
      body: { space_id, name, parent_id, module },
    });
  }

  listQuestions(params = {}) {
    return this.requestJson("GET", "/api/open/v1/questions", { query: params });
  }

  getQuestion(id) {
    return this.requestJson("GET", `/api/open/v1/questions/${encodeURIComponent(id)}`);
  }

  createQuestion(payload) {
    return this.requestJson("POST", "/api/open/v1/questions", { body: payload });
  }

  findSimilarQuestions({ text, space_id, limit = 6 }) {
    return this.requestJson("POST", "/api/open/v1/questions/similar", {
      body: {
        text: String(text || "").slice(0, 4000),
        ...(space_id ? { space_id } : {}),
        limit,
      },
    });
  }

  uploadImage({ file, filename = "clip.png", space_id, catalog_id }) {
    const form = new FormData();
    form.append("file", file, filename);
    if (space_id != null) form.append("space_id", String(space_id));
    if (catalog_id != null) form.append("catalog_id", String(catalog_id));
    return this.requestJson("POST", "/api/open/v1/images", { body: form });
  }

  ocrImageCloud({ file, filename = "snip.png", space_id, catalog_id }) {
    const form = new FormData();
    form.append("file", file, filename);
    if (space_id != null) form.append("space_id", String(space_id));
    if (catalog_id != null) form.append("catalog_id", String(catalog_id));
    return this.requestJson("POST", "/api/open/v1/ai/ocr", { body: form });
  }

  listVocab({ updated_since, include_deleted, mastered, q, limit } = {}) {
    return this.requestJson("GET", "/api/open/v1/practice/vocab", {
      query: {
        updated_since,
        include_deleted: include_deleted ? "1" : undefined,
        mastered: mastered === undefined ? undefined : mastered ? "1" : "0",
        q,
        limit,
      },
    });
  }

  upsertVocab(payload) {
    return this.requestJson("PUT", "/api/open/v1/practice/vocab", { body: payload });
  }
}

// --- S256 PKCE 公开客户端授权助手（浏览器 Web Crypto & Node 20+ 通用） ---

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
  scopes = DEFAULT_OAUTH_SCOPES,
  codeChallenge,
  state,
}) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  const url = new URL(`${base}/api/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", Array.isArray(scopes) ? scopes.join(" ") : String(scopes));
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url.toString();
}

export async function exchangePublicAuthorizationCode({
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
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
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

/**
 * 解析同砚桌面端 data/local-bridge.json 文本内容（纯本机解析，不上传）。
 */
export function parseBridgeJsonText(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText || ""));
  } catch {
    throw new Error("local-bridge.json 格式无效，请粘贴完整的 JSON 内容");
  }
  const apiBase = String(parsed?.api_base || "").trim().replace(/\/+$/, "");
  const token = String(parsed?.token || "").trim();
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(apiBase)) {
    throw new Error("桥接地址必须为本机回环地址（http://127.0.0.1:<port>）");
  }
  if (token.length < 16) {
    throw new Error("桥接令牌长度不足，请确认同砚桌面端正在运行");
  }
  return {
    desktopBaseUrl: apiBase,
    desktopToken: token,
    port: Number(parsed?.port || 0),
    pid: Number(parsed?.pid || 0),
  };
}

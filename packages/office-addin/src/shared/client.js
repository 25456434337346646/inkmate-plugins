// 同砚（Inkmate / tiku）Open API v1 零依赖客户端（专供 Word / WPS 加载项与浏览器/Node 共用）。

import {
  DEFAULT_OFFICE_ADDIN_SCOPES,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  generatePkcePair,
  parseAuthorizationCallback,
} from "./pkce.js";

export {
  DEFAULT_OFFICE_ADDIN_SCOPES,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  generatePkcePair,
  parseAuthorizationCallback,
};

const CODE_MESSAGES = {
  invalid_token: "令牌无效、已过期或已吊销，请重新生成或重新授权",
  insufficient_scope: "当前令牌缺少该操作所需权限，请在同砚重新勾选对应权限",
  rate_limited: "请求过于频繁或已达今日配额，请稍后再试",
  not_found: "目标空间、目录或题目不存在，或当前账号无权访问",
  readonly_space: "目标空间为只读或公开空间，无法写入题目",
  invalid_request: "请求参数不完整或格式有误",
  export_failed: "导出失败，请检查题目是否存在或重试",
};

export class InkmateApiError extends Error {
  constructor({ status, code = "request_failed", message, scope, retryAfter }) {
    const fallback = CODE_MESSAGES[code] ?? `请求失败（HTTP ${status}）`;
    super(message || fallback);
    this.name = "InkmateApiError";
    this.status = status;
    this.code = code;
    this.scope = scope;
    this.retryAfter = retryAfter;
  }
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("仅支持 http:// 或 https:// 地址");
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    throw new Error("同砚服务地址格式不正确，请输入完整地址（例如 https://inkmate.work 或 http://127.0.0.1:3000）");
  }
}

export function parseDesktopBridgeJson(raw) {
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("local-bridge.json 内容不是合法 JSON 对象");
  }
  const apiBase = String(parsed.api_base || "").trim().replace(/\/+$/, "");
  const token = String(parsed.token || "").trim();
  if (!apiBase || (!apiBase.startsWith("http://127.0.0.1:") && !apiBase.startsWith("http://localhost:"))) {
    throw new Error("桌面桥接 api_base 必须是本机回环地址（http://127.0.0.1:<端口>）");
  }
  if (token.length < 16) {
    throw new Error("桌面桥接 token 格式无效");
  }
  return {
    version: Number(parsed.version || 1),
    pid: Number(parsed.pid || 0),
    port: Number(parsed.port || new URL(apiBase).port || 0),
    api_base: apiBase,
    token,
    started_at: String(parsed.started_at || ""),
  };
}

export class InkmateOfficeClient {
  constructor({ baseUrl = "", token = "", fetchImpl, timeoutMs = 30_000 } = {}) {
    this.baseUrl = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    this.token = String(token || "").trim();
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = timeoutMs;
  }

  setConfig({ baseUrl, token }) {
    if (baseUrl !== undefined) {
      this.baseUrl = baseUrl ? normalizeBaseUrl(baseUrl) : "";
    }
    if (token !== undefined) {
      this.token = String(token || "").trim();
    }
  }

  setToken(token) {
    this.token = String(token || "").trim();
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.token);
  }

  async requestJson(method, path, { query, body } = {}) {
    if (!this.baseUrl) throw new Error("尚未配置同砚服务地址");
    if (!this.token) throw new Error("尚未配置访问令牌");

    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") {
          url.searchParams.set(key, String(value));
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
      if (body !== undefined) {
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
        const retryHeader = response.headers?.get?.("retry-after");
        throw new InkmateApiError({
          status: response.status,
          code: String(parsed.error || "request_failed"),
          message: typeof parsed.error_description === "string" ? parsed.error_description : undefined,
          scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
          retryAfter: retryHeader ? Number(retryHeader) : undefined,
        });
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async requestBinary(method, path, body) {
    if (!this.baseUrl) throw new Error("尚未配置同砚服务地址");
    if (!this.token) throw new Error("尚未配置访问令牌");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        let parsed = {};
        try {
          parsed = await response.json();
        } catch {
          parsed = {};
        }
        throw new InkmateApiError({
          status: response.status,
          code: String(parsed.error || "export_failed"),
          message: typeof parsed.error_description === "string" ? parsed.error_description : undefined,
          scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
        });
      }
      return new Uint8Array(await response.arrayBuffer());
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

  getCatalogTree({ space_id, spaceId, module = "question" } = {}) {
    const resolvedSpaceId = space_id ?? spaceId;
    return this.requestJson("GET", "/api/open/v1/catalogs", {
      query: {
        space_id: resolvedSpaceId,
        module,
      },
    });
  }

  createCatalog({ space_id, name, parent_id = null, module = "question" }) {
    return this.requestJson("POST", "/api/open/v1/catalogs", {
      body: { space_id, name, parent_id, module },
    });
  }

  listQuestions({
    space_id,
    spaceId,
    catalog_id,
    catalogId,
    keyword,
    type,
    difficulty,
    knowledge,
    tags,
    page = 1,
    pageSize = 20,
  } = {}) {
    return this.requestJson("GET", "/api/open/v1/questions", {
      query: {
        space_id: space_id ?? spaceId,
        catalog_id: catalog_id ?? catalogId,
        keyword,
        type,
        difficulty,
        knowledge,
        tags,
        page,
        pageSize,
      },
    });
  }

  getQuestion(id) {
    return this.requestJson("GET", `/api/open/v1/questions/${id}`);
  }

  createQuestion(payload) {
    return this.requestJson("POST", "/api/open/v1/questions", { body: payload });
  }

  findSimilarQuestions({ text, space_id, spaceId, limit = 8 }) {
    const body = { text, limit };
    const resolvedSpaceId = space_id ?? spaceId;
    if (resolvedSpaceId != null && resolvedSpaceId !== "") {
      body.space_id = Number(resolvedSpaceId);
    }
    return this.requestJson("POST", "/api/open/v1/questions/similar", { body });
  }

  exportOoxml({
    question_ids,
    title,
    with_answer = false,
    allow_missing_assets = true,
    include_docx_base64 = true,
  }) {
    return this.requestJson("POST", "/api/open/v1/export/ooxml", {
      body: {
        question_ids,
        title,
        with_answer,
        allow_missing_assets,
        include_docx_base64,
      },
    });
  }

  exportDocx({
    question_ids,
    title,
    with_answer = false,
    allow_missing_assets = true,
  }) {
    return this.requestBinary("POST", "/api/open/v1/export/docx", {
      question_ids,
      title,
      with_answer,
      allow_missing_assets,
    });
  }
}

export { InkmateOfficeClient as InkmateClient };

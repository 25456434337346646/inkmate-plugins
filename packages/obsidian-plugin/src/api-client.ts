// 同砚 Open API v1 零依赖 HTTP 客户端（支持浏览器/Node fetch 及 Obsidian requestUrl 适配）。

import type { ObsidianRequestUrlParam, ObsidianRequestUrlResponse } from "./obsidian-types.js";
import type {
  CreateQuestionPayload,
  InkmateCatalogNode,
  InkmateKnowledgeCardDetail,
  InkmateKnowledgeCardSummary,
  InkmateQuestion,
  InkmateSpace,
  InkmateUserProfile,
} from "./types.js";

const CODE_MESSAGES: Record<string, string> = {
  invalid_token: "令牌无效、已过期或已吊销，请重新生成或重新登录同砚",
  insufficient_scope: "当前令牌缺少该操作所需权限，请在同砚个人中心勾选对应权限后重新授权",
  rate_limited: "请求过于频繁或已达今日配额，请稍后再试",
  not_found: "目标空间、目录、卡片或题目不存在，或当前账号无权访问",
  readonly_space: "目标空间为只读或公开空间，无法写入",
  conflict: "远端知识卡片修订号已变更（版本冲突），已保护本地笔记不被覆盖",
  invalid_request: "请求参数不完整或格式有误",
};

export class InkmateApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly scope?: string;
  readonly retryAfter?: number;

  constructor(input: {
    status: number;
    code: string;
    message?: string;
    scope?: string;
    retryAfter?: number;
  }) {
    const fallback = CODE_MESSAGES[input.code] ?? `请求失败（HTTP ${input.status}）`;
    super(input.message || fallback);
    this.name = "InkmateApiError";
    this.status = input.status;
    this.code = input.code;
    this.scope = input.scope;
    this.retryAfter = input.retryAfter;
  }
}

export interface MinimalFetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<MinimalFetchResponse>;

/**
 * 将 Obsidian 的 `requestUrl` 适配为标准 `FetchLike`，避免跨源（CORS）策略拦截自部署同砚实例。
 */
export function createObsidianFetch(
  requestUrl: (param: ObsidianRequestUrlParam) => Promise<ObsidianRequestUrlResponse>,
): FetchLike {
  return async (url, init = {}) => {
    const res = await requestUrl({
      url,
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      throw: false,
    });
    const normalizedHeaders = new Map<string, string>();
    for (const [key, value] of Object.entries(res.headers ?? {})) {
      normalizedHeaders.set(key.toLowerCase(), String(value));
    }
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get(name: string): string | null {
          return normalizedHeaders.get(name.toLowerCase()) ?? null;
        },
      },
      async text(): Promise<string> {
        return typeof res.text === "string" ? res.text : "";
      },
    };
  };
}

export interface InkmateApiClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export class InkmateApiClient {
  readonly baseUrl: string;
  private token: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: InkmateApiClientOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    this.token = options.token.trim();
    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) => globalThis.fetch(url, init) as Promise<MinimalFetchResponse>);
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  setToken(token: string): void {
    this.token = token.trim();
  }

  private async requestJson<T>(
    method: string,
    apiPath: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${apiPath}`);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
      };
      let payload: string | undefined;
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(options.body);
      }

      const response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: payload,
        signal: controller?.signal,
      });

      const text = await response.text();
      let parsed: Record<string, unknown> = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          parsed = { error_description: text };
        }
      }

      if (!response.ok) {
        const retryHeader = response.headers.get("retry-after");
        throw new InkmateApiError({
          status: response.status,
          code: String(parsed.error ?? (response.status === 409 ? "conflict" : "request_failed")),
          message: typeof parsed.error_description === "string" ? parsed.error_description : undefined,
          scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
          retryAfter: retryHeader ? Number(retryHeader) : undefined,
        });
      }

      return parsed as T;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  getMe(): Promise<{ user: InkmateUserProfile }> {
    return this.requestJson("GET", "/api/open/v1/me");
  }

  listSpaces(): Promise<{ items: InkmateSpace[]; total: number }> {
    return this.requestJson("GET", "/api/open/v1/spaces");
  }

  getCatalogTree(params: {
    space_id?: number;
    module?: "question" | "knowledge" | "file" | "exam";
  } = {}): Promise<{
    module: string;
    space_id: number | null;
    items: InkmateCatalogNode[];
    pinned_catalog_ids: number[];
  }> {
    return this.requestJson("GET", "/api/open/v1/catalogs", { query: params });
  }

  listKnowledgeCards(params: {
    space_id?: number;
    spaceId?: number;
    catalog_id?: number;
    catalogId?: number;
    keyword?: string;
    q?: string;
    kind?: string;
    page?: number;
    pageSize?: number;
  } = {}): Promise<{
    items: InkmateKnowledgeCardSummary[];
    total: number;
    page: number;
    page_size: number;
  }> {
    return this.requestJson("GET", "/api/open/v1/knowledge", {
      query: {
        space_id: params.space_id ?? params.spaceId,
        catalog_id: params.catalog_id ?? params.catalogId,
        keyword: params.keyword ?? params.q,
        kind: params.kind,
        page: params.page,
        pageSize: params.pageSize,
      },
    });
  }

  getKnowledgeCard(id: number): Promise<{ card: InkmateKnowledgeCardDetail }> {
    return this.requestJson("GET", `/api/open/v1/knowledge/${id}`);
  }

  createKnowledgeCard(input: {
    title: string;
    space_id?: number;
    catalog_id?: number;
    kind?: string;
    body?: string;
    summary?: string;
    kp_name?: string;
  }): Promise<{ card: InkmateKnowledgeCardDetail }> {
    return this.requestJson("POST", "/api/open/v1/knowledge", { body: input });
  }

  updateKnowledgeCard(
    id: number,
    patch: {
      revision?: number;
      title?: string;
      kind?: string;
      body?: string;
      summary?: string;
      kp_name?: string;
      catalog_id?: number | null;
    },
  ): Promise<{ card: InkmateKnowledgeCardDetail }> {
    return this.requestJson("PATCH", `/api/open/v1/knowledge/${id}`, { body: patch });
  }

  listQuestions(params: {
    space_id?: number;
    spaceId?: number;
    catalog_id?: number;
    catalogId?: number;
    keyword?: string;
    knowledge?: string;
    tag?: string;
    type?: string;
    difficulty?: number;
    page?: number;
    pageSize?: number;
  } = {}): Promise<{
    items: InkmateQuestion[];
    total: number;
    page: number;
    page_size: number;
    total_pages: number;
  }> {
    return this.requestJson("GET", "/api/open/v1/questions", {
      query: {
        space_id: params.space_id ?? params.spaceId,
        catalog_id: params.catalog_id ?? params.catalogId,
        keyword: params.keyword,
        knowledge: params.knowledge,
        tags: params.tag,
        type: params.type,
        difficulty: params.difficulty,
        page: params.page,
        pageSize: params.pageSize,
      },
    });
  }

  getQuestion(id: number): Promise<{ question: InkmateQuestion }> {
    return this.requestJson("GET", `/api/open/v1/questions/${id}`);
  }

  createQuestion(payload: CreateQuestionPayload): Promise<{ question: InkmateQuestion }> {
    return this.requestJson("POST", "/api/open/v1/questions", { body: payload });
  }
}

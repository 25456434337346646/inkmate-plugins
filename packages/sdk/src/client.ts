// @inkmate/sdk 核心客户端（零外部依赖，兼容浏览器扩展、Office.js、Obsidian 与 Node.js）。

import { InkmateApiError } from "./errors.js";
import type {
  CreateQuestionPayload,
  InkmateCatalog,
  InkmateCatalogNode,
  InkmateFavoriteItem,
  InkmateImage,
  InkmateKnowledgeCardDetail,
  InkmateKnowledgeCardSummary,
  InkmateOcrResult,
  InkmateOoxmlExportResult,
  InkmateQuestion,
  InkmateShareResult,
  InkmateSpace,
  InkmateTopicListDetail,
  InkmateTopicListSummary,
  InkmateUserProfile,
  InkmateVocabEntry,
  UpsertVocabPayload,
} from "./types.js";

export interface InkmateClientOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class InkmateClient {
  readonly baseUrl: string;
  private token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: InkmateClientOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
    this.token = options.token.trim();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  setToken(token: string): void {
    this.token = token.trim();
  }

  private async requestJson<T>(
    method: string,
    path: string,
    options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
      };
      let payload: BodyInit | undefined;
      if (options.body instanceof FormData) {
        payload = options.body;
      } else if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(options.body);
      }
      const response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: payload,
        signal: controller.signal,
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
          code: String(parsed.error ?? "request_failed"),
          message: typeof parsed.error_description === "string" ? parsed.error_description : undefined,
          scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
          retryAfter: retryHeader ? Number(retryHeader) : undefined,
        });
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestBinary(method: string, path: string, body: unknown): Promise<Uint8Array> {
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
        let parsed: Record<string, unknown> = {};
        try {
          parsed = (await response.json()) as Record<string, unknown>;
        } catch {
          /* ignore */
        }
        throw new InkmateApiError({
          status: response.status,
          code: String(parsed.error ?? "export_failed"),
          message: typeof parsed.error_description === "string" ? parsed.error_description : undefined,
        });
      }
      return new Uint8Array(await response.arrayBuffer());
    } finally {
      clearTimeout(timer);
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

  createCatalog(input: {
    space_id: number;
    name: string;
    parent_id?: number | null;
    module?: "question" | "knowledge" | "file" | "exam";
  }): Promise<{ catalog: InkmateCatalog }> {
    return this.requestJson("POST", "/api/open/v1/catalogs", { body: input });
  }

  listQuestions(params: {
    space_id?: number;
    spaceId?: number;
    catalog_id?: number;
    catalogId?: number;
    keyword?: string;
    knowledge?: string;
    tags?: string;
    tag?: string;
    type?: string;
    difficulty?: number;
    page?: number;
    pageSize?: number;
    page_size?: number;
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
        tags: params.tags ?? params.tag,
        type: params.type,
        difficulty: params.difficulty,
        page: params.page,
        pageSize: params.pageSize ?? params.page_size,
      },
    });
  }

  getQuestion(id: number): Promise<{ question: InkmateQuestion }> {
    return this.requestJson("GET", `/api/open/v1/questions/${id}`);
  }

  createQuestion(payload: CreateQuestionPayload): Promise<{ question: InkmateQuestion }> {
    return this.requestJson("POST", "/api/open/v1/questions", { body: payload });
  }

  findSimilarQuestions(input: {
    text: string;
    space_id?: number;
    limit?: number;
  }): Promise<{ items: InkmateQuestion[]; total: number }> {
    return this.requestJson("POST", "/api/open/v1/questions/similar", { body: input });
  }

  uploadImage(input: {
    file: Blob;
    filename?: string;
    space_id?: number;
    catalog_id?: number;
  }): Promise<{ image: InkmateImage }> {
    const form = new FormData();
    form.append("file", input.file, input.filename ?? "clip.png");
    if (input.space_id != null) form.append("space_id", String(input.space_id));
    if (input.catalog_id != null) form.append("catalog_id", String(input.catalog_id));
    return this.requestJson("POST", "/api/open/v1/images", { body: form });
  }

  ocrImageCloud(input: {
    file: Blob;
    filename?: string;
    space_id?: number;
    catalog_id?: number;
  }): Promise<InkmateOcrResult> {
    const form = new FormData();
    form.append("file", input.file, input.filename ?? "snip.png");
    if (input.space_id != null) form.append("space_id", String(input.space_id));
    if (input.catalog_id != null) form.append("catalog_id", String(input.catalog_id));
    return this.requestJson("POST", "/api/open/v1/ai/ocr", { body: form });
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
    page_size?: number;
  } = {}): Promise<{ items: InkmateKnowledgeCardSummary[]; total: number; page: number; page_size: number }> {
    return this.requestJson("GET", "/api/open/v1/knowledge", {
      query: {
        space_id: params.space_id ?? params.spaceId,
        catalog_id: params.catalog_id ?? params.catalogId,
        keyword: params.keyword ?? params.q,
        kind: params.kind,
        page: params.page,
        pageSize: params.pageSize ?? params.page_size,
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

  listFavorites(params: {
    kind?: "favorite" | "wrong";
    include_questions?: boolean;
  } = {}): Promise<{ items: InkmateFavoriteItem[]; total: number }> {
    return this.requestJson("GET", "/api/open/v1/practice/favorites", {
      query: {
        kind: params.kind,
        include_questions: params.include_questions ? "1" : undefined,
      },
    });
  }

  setFavorite(
    questionId: number,
    input: { kind: "favorite" | "wrong"; note?: string },
  ): Promise<{ item: InkmateFavoriteItem }> {
    return this.requestJson("PUT", `/api/open/v1/practice/favorites/${questionId}`, { body: input });
  }

  removeFavorite(questionId: number, kind: "favorite" | "wrong"): Promise<{ removed: boolean }> {
    return this.requestJson("DELETE", `/api/open/v1/practice/favorites/${questionId}`, { query: { kind } });
  }

  listVocab(params: {
    updated_since?: string;
    include_deleted?: boolean;
    mastered?: boolean;
    q?: string;
    limit?: number;
  } = {}): Promise<{ items: InkmateVocabEntry[]; total: number; server_time: string }> {
    return this.requestJson("GET", "/api/open/v1/practice/vocab", {
      query: {
        updated_since: params.updated_since,
        include_deleted: params.include_deleted ? "1" : undefined,
        mastered: params.mastered === undefined ? undefined : params.mastered ? "1" : "0",
        q: params.q,
        limit: params.limit,
      },
    });
  }

  upsertVocab(payload: UpsertVocabPayload): Promise<{ item: InkmateVocabEntry }> {
    return this.requestJson("PUT", "/api/open/v1/practice/vocab", { body: payload });
  }

  deleteVocab(headword: string): Promise<{ deleted: boolean }> {
    return this.requestJson("DELETE", `/api/open/v1/practice/vocab/${encodeURIComponent(headword)}`);
  }

  listTopicLists(spaceId: number): Promise<{ items: InkmateTopicListSummary[]; total: number }> {
    return this.requestJson("GET", "/api/open/v1/topic-lists", { query: { space_id: spaceId } });
  }

  getTopicList(id: number): Promise<{ topic_list: InkmateTopicListDetail }> {
    return this.requestJson("GET", `/api/open/v1/topic-lists/${id}`);
  }

  exportOoxml(input: {
    question_ids: number[];
    title?: string;
    with_answer?: boolean;
    allow_missing_assets?: boolean;
    include_docx_base64?: boolean;
  }): Promise<InkmateOoxmlExportResult> {
    return this.requestJson("POST", "/api/open/v1/export/ooxml", { body: input });
  }

  exportDocx(input: {
    question_ids: number[];
    title?: string;
    with_answer?: boolean;
    allow_missing_assets?: boolean;
  }): Promise<Uint8Array> {
    return this.requestBinary("POST", "/api/open/v1/export/docx", input);
  }

  createShare(input: {
    question_ids: number[];
    title?: string;
    expires_in_days?: number | null;
  }): Promise<{ share: InkmateShareResult }> {
    return this.requestJson("POST", "/api/open/v1/shares", { body: input });
  }
}

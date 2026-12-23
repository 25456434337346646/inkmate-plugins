// @inkmate/mcp-server 工具注册表与执行调度（基于 @inkmate/sdk，零外部运行时依赖）。

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  InkmateApiError,
  type CreateQuestionPayload,
  type InkmateClient,
  type InkmateSubQuestion,
  type UpsertVocabPayload,
} from "@inkmate/sdk";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

interface ToolEntry {
  definition: McpToolDefinition;
  handler: (client: InkmateClient, args: Record<string, unknown>) => Promise<unknown>;
}

const MODULE_ENUM = ["question", "knowledge", "file", "exam"] as const;
const QUESTION_TYPE_ENUM = ["single", "multiple", "judge", "blank", "proof", "calc", "answer"] as const;

type CatalogModule = (typeof MODULE_ENUM)[number];

class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolInputError("工具参数必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") throw new ToolInputError(`参数 ${key} 必须是字符串`);
  return val;
}

function requiredNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = optionalString(args, key)?.trim();
  if (!val) throw new ToolInputError(`缺少必填字符串参数 ${key}`);
  return val;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string, fallbackKey?: string): number | undefined {
  const raw = args[key] !== undefined ? args[key] : fallbackKey ? args[fallbackKey] : undefined;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new ToolInputError(`参数 ${key} 必须是正整数`);
  }
  return raw;
}

function requiredPositiveInt(args: Record<string, unknown>, key: string): number {
  const val = optionalPositiveInt(args, key);
  if (val === undefined) throw new ToolInputError(`缺少必填正整数参数 ${key}`);
  return val;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new ToolInputError(`参数 ${key} 必须是非负整数`);
  }
  return raw;
}

function optionalNullablePositiveInt(args: Record<string, unknown>, key: string): number | null | undefined {
  if (!(key in args) || args[key] === undefined) return undefined;
  if (args[key] === null) return null;
  return requiredPositiveInt(args, key);
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "boolean") throw new ToolInputError(`参数 ${key} 必须是布尔值`);
  return raw;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new ToolInputError(`参数 ${key} 必须是字符串数组`);
  }
  return raw as string[];
}

function requiredPositiveIntArray(args: Record<string, unknown>, key: string): number[] {
  const raw = args[key];
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some((item) => typeof item !== "number" || !Number.isInteger(item) || item <= 0)
  ) {
    throw new ToolInputError(`参数 ${key} 必须是非空正整数数组`);
  }
  return raw as number[];
}

function optionalStringRecord(args: Record<string, unknown>, key: string): Record<string, string> | undefined {
  const raw = args[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolInputError(`参数 ${key} 必须是键值均为字符串的对象`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string") throw new ToolInputError(`参数 ${key}.${k} 必须是字符串`);
    out[k] = v;
  }
  return out;
}

function optionalCatalogModule(args: Record<string, unknown>, key = "module"): CatalogModule | undefined {
  const raw = optionalString(args, key);
  if (raw === undefined) return undefined;
  if (!(MODULE_ENUM as readonly string[]).includes(raw)) {
    throw new ToolInputError(`参数 ${key} 必须是 ${MODULE_ENUM.join(" / ")} 之一`);
  }
  return raw as CatalogModule;
}

function optionalSubQuestions(args: Record<string, unknown>): InkmateSubQuestion[] | undefined {
  const raw = args.sub_questions;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new ToolInputError("参数 sub_questions 必须是数组");
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ToolInputError(`sub_questions[${idx}] 必须是对象`);
    }
    const obj = item as Record<string, unknown>;
    const stem = requiredNonEmptyString(obj, "stem");
    const type = optionalString(obj, "type") ?? "answer";
    const sub: InkmateSubQuestion = { type, stem };
    const id = optionalString(obj, "id");
    const number = optionalString(obj, "number");
    const typeLabel = optionalString(obj, "type_label");
    const options = optionalStringArray(obj, "options");
    const answer = optionalString(obj, "answer");
    const analysis = optionalString(obj, "analysis");
    if (id !== undefined) sub.id = id;
    if (number !== undefined) sub.number = number;
    if (typeLabel !== undefined) sub.type_label = typeLabel;
    if (options !== undefined) sub.options = options;
    if (answer !== undefined) sub.answer = answer;
    if (analysis !== undefined) sub.analysis = analysis;
    return sub;
  });
}

const TOOL_ENTRIES: readonly ToolEntry[] = [
  {
    definition: {
      name: "inkmate_get_me",
      title: "获取当前同砚账号信息",
      description: "验证当前同砚（Inkmate / tiku）连接与令牌是否有效，并返回当前登录用户的 ID 与昵称。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client) => client.getMe(),
  },
  {
    definition: {
      name: "inkmate_list_spaces",
      title: "列出同砚空间",
      description:
        "列出当前账号可访问的全部同砚空间（含空间 ID、名称、公开/只读标记与学科领域画像 domain_profile_key）。写题或建卡片前应先确认目标空间非只读。",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client) => client.listSpaces(),
  },
  {
    definition: {
      name: "inkmate_get_catalog_tree",
      title: "获取目录树",
      description:
        "获取指定空间和模块（question 题目、knowledge 知识卡片、file 文件或 exam 试卷）的层级目录树及每节点题量/卡片数，用于选择录题或建卡目标目录。",
      inputSchema: {
        type: "object",
        properties: {
          space_id: { type: "integer", minimum: 1, description: "空间 ID（可选；省略时由服务端返回默认可见目录）" },
          module: {
            type: "string",
            enum: [...MODULE_ENUM],
            description: "目录所属模块，默认 question",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.getCatalogTree({
        space_id: optionalPositiveInt(args, "space_id", "spaceId"),
        module: optionalCatalogModule(args),
      }),
  },
  {
    definition: {
      name: "inkmate_create_catalog",
      title: "创建目录",
      description: "在指定可写空间下新建目录节点（支持指定父目录 parent_id 和模块 module）。",
      inputSchema: {
        type: "object",
        properties: {
          space_id: { type: "integer", minimum: 1, description: "目标空间 ID（必填）" },
          name: { type: "string", minLength: 1, description: "新建目录名称（必填）" },
          parent_id: {
            type: ["integer", "null"],
            minimum: 1,
            description: "父目录 ID；根级目录传 null 或省略",
          },
          module: {
            type: "string",
            enum: [...MODULE_ENUM],
            description: "目录所属模块，默认 question",
          },
        },
        required: ["space_id", "name"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.createCatalog({
        space_id: requiredPositiveInt(args, "space_id"),
        name: requiredNonEmptyString(args, "name"),
        parent_id: optionalNullablePositiveInt(args, "parent_id"),
        module: optionalCatalogModule(args),
      }),
  },
  {
    definition: {
      name: "inkmate_search_questions",
      title: "检索题目",
      description:
        "按空间、目录、关键词、知识点、标签、题型原型与难度分页检索同砚题库中的题目列表。",
      inputSchema: {
        type: "object",
        properties: {
          space_id: { type: "integer", minimum: 1, description: "按空间 ID 筛选" },
          catalog_id: { type: "integer", minimum: 1, description: "按目录 ID 筛选" },
          keyword: { type: "string", description: "题干/标题关键词" },
          knowledge: { type: "string", description: "知识点名称筛选" },
          tag: { type: "string", description: "标签筛选" },
          type: {
            type: "string",
            enum: [...QUESTION_TYPE_ENUM],
            description: "题型结构原型（single/multiple/judge/blank/proof/calc/answer）",
          },
          difficulty: { type: "integer", minimum: 1, maximum: 5, description: "难度等级（1–5）" },
          page: { type: "integer", minimum: 1, description: "页码（从 1 开始）" },
          page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页数量（1–100）" },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.listQuestions({
        spaceId: optionalPositiveInt(args, "space_id", "spaceId"),
        catalogId: optionalPositiveInt(args, "catalog_id", "catalogId"),
        keyword: optionalString(args, "keyword"),
        knowledge: optionalString(args, "knowledge"),
        tag: optionalString(args, "tag"),
        type: optionalString(args, "type"),
        difficulty: optionalPositiveInt(args, "difficulty"),
        page: optionalPositiveInt(args, "page"),
        pageSize: optionalPositiveInt(args, "page_size", "pageSize"),
      }),
  },
  {
    definition: {
      name: "inkmate_get_question",
      title: "获取单题详情",
      description: "按题目 ID 获取完整题目数据，包括题干、选项、一材多题子题、答案、多解法解析、学科动态块 extra_blocks、标签与知识点。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1, description: "题目 ID（必填）" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) => client.getQuestion(requiredPositiveInt(args, "id")),
  },
  {
    definition: {
      name: "inkmate_find_similar_questions",
      title: "相似题查重",
      description:
        "根据题干片段在同砚题库中检索相似题或重复题。强烈建议在调用 inkmate_create_question 入库前先调用本工具查重，避免重复录题。",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", minLength: 1, description: "待查重的题干文本（必填）" },
          space_id: { type: "integer", minimum: 1, description: "限定查重的空间 ID（可选）" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "最多返回相似题数量（可选）" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.findSimilarQuestions({
        text: requiredNonEmptyString(args, "text"),
        space_id: optionalPositiveInt(args, "space_id", "spaceId"),
        limit: optionalPositiveInt(args, "limit"),
      }),
  },
  {
    definition: {
      name: "inkmate_create_question",
      title: "录入新题",
      description:
        "向指定可写目录录入一道结构化题目，支持 LaTeX 公式（$...$/$$...$$/\\ce/\\pu）、正文强调（~~波浪线~~/==着重号==/++下划线++/> 引文）、挖空（____/__1__）、一材多题 sub_questions、九科动态块 extra_blocks 与知识卡片双链 [[卡片标题]]。",
      inputSchema: {
        type: "object",
        properties: {
          catalog_id: { type: "integer", minimum: 1, description: "目标目录 ID（必填）" },
          stem: { type: "string", minLength: 1, description: "题干正文（必填，同砚 Markdown + LaTeX 语法）" },
          type: {
            type: "string",
            enum: [...QUESTION_TYPE_ENUM],
            description: "底层题型结构原型（single/multiple/judge/blank/proof/calc/answer）",
          },
          type_label: { type: "string", description: "自由业务题型显示名（如“完形填空”“文言文阅读”“实验探究”）" },
          numbering_mode: {
            type: "string",
            enum: ["grouped", "continuous"],
            description: "一材多题编号模式：grouped 按题分组 (1)(2)；continuous 卷面连续编号（适合完形/七选五/语法填空）",
          },
          sub_questions: {
            type: "array",
            description: "一材多题子题列表",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                number: { type: "string" },
                type: { type: "string", enum: [...QUESTION_TYPE_ENUM] },
                type_label: { type: "string" },
                stem: { type: "string", minLength: 1 },
                options: { type: "array", items: { type: "string" } },
                answer: { type: "string" },
                analysis: { type: "string" },
              },
              required: ["stem"],
            },
          },
          difficulty: { type: "integer", minimum: 1, maximum: 5, description: "难度等级（1–5）" },
          option_columns: { type: "integer", minimum: 1, maximum: 4, description: "选项排版列数（1–4）" },
          title: { type: "string", description: "题目标题（可选）" },
          number: { type: "string", description: "原卷题号（可选）" },
          year: { type: "integer", minimum: 1900, maximum: 2100, description: "年份（可选）" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "选项列表（单选/多选选项，或七选五/选词填空的共享候选池）",
          },
          answer: { type: "string", description: "参考答案" },
          analysis: { type: "string", description: "主解析内容" },
          analysis_methods: {
            type: "array",
            items: { type: "string" },
            description: "多解法补充解析列表（如方法二、方法三）",
          },
          extra_blocks: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
              "学科动态块字典，常见键：approach（思路分析）、commentary（评注）、scoring_rubric（采分点）、literary_translation（白话译文）、appreciation（作品赏析/材料解读）、language_notes（词汇与长难句）",
          },
          translation: { type: "string", description: "参考译文（兼容字段）" },
          source: { type: "string", description: "题目来源（如“2025 全国新课标 I 卷”）" },
          region: { type: "string", description: "地区（可选）" },
          tags: { type: "array", items: { type: "string" }, description: "标签列表" },
          knowledge: { type: "array", items: { type: "string" }, description: "知识点列表" },
        },
        required: ["catalog_id", "stem"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handler: (client, args) => {
      const payload: CreateQuestionPayload = {
        catalog_id: requiredPositiveInt(args, "catalog_id"),
        stem: requiredNonEmptyString(args, "stem"),
      };
      const type = optionalString(args, "type");
      const typeLabel = optionalString(args, "type_label");
      const numberingMode = optionalString(args, "numbering_mode");
      if (numberingMode !== undefined && numberingMode !== "grouped" && numberingMode !== "continuous") {
        throw new ToolInputError("参数 numbering_mode 必须是 grouped 或 continuous");
      }
      const subQuestions = optionalSubQuestions(args);
      const difficulty = optionalPositiveInt(args, "difficulty");
      const optionColumns = optionalPositiveInt(args, "option_columns");
      const title = optionalString(args, "title");
      const number = optionalString(args, "number");
      const year = optionalPositiveInt(args, "year");
      const options = optionalStringArray(args, "options");
      const answer = optionalString(args, "answer");
      const analysis = optionalString(args, "analysis");
      const analysisMethods = optionalStringArray(args, "analysis_methods");
      const extraBlocks = optionalStringRecord(args, "extra_blocks");
      const translation = optionalString(args, "translation");
      const source = optionalString(args, "source");
      const region = optionalString(args, "region");
      const tags = optionalStringArray(args, "tags");
      const knowledge = optionalStringArray(args, "knowledge");

      if (type !== undefined) payload.type = type;
      if (typeLabel !== undefined) payload.type_label = typeLabel;
      if (numberingMode !== undefined) payload.numbering_mode = numberingMode;
      if (subQuestions !== undefined) payload.sub_questions = subQuestions;
      if (difficulty !== undefined) payload.difficulty = difficulty;
      if (optionColumns !== undefined) payload.option_columns = optionColumns;
      if (title !== undefined) payload.title = title;
      if (number !== undefined) payload.number = number;
      if (year !== undefined) payload.year = year;
      if (options !== undefined) payload.options = options;
      if (answer !== undefined) payload.answer = answer;
      if (analysis !== undefined) payload.analysis = analysis;
      if (analysisMethods !== undefined) payload.analysis_methods = analysisMethods;
      if (extraBlocks !== undefined) payload.extra_blocks = extraBlocks;
      if (translation !== undefined) payload.translation = translation;
      if (source !== undefined) payload.source = source;
      if (region !== undefined) payload.region = region;
      if (tags !== undefined) payload.tags = tags;
      if (knowledge !== undefined) payload.knowledge = knowledge;

      return client.createQuestion(payload);
    },
  },
  {
    definition: {
      name: "inkmate_list_knowledge_cards",
      title: "列出知识卡片",
      description: "按空间、目录、关键词或卡片类型检索同砚知识卡片列表。",
      inputSchema: {
        type: "object",
        properties: {
          space_id: { type: "integer", minimum: 1, description: "按空间 ID 筛选" },
          catalog_id: { type: "integer", minimum: 1, description: "按知识目录 ID 筛选" },
          keyword: { type: "string", description: "按标题或正文搜索" },
          q: { type: "string", description: "按标题或正文搜索（keyword 别名）" },
          kind: { type: "string", description: "卡片类型（如 concept/theorem/formula/method/example/note）" },
          page: { type: "integer", minimum: 1, description: "页码" },
          page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页数量" },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.listKnowledgeCards({
        space_id: optionalPositiveInt(args, "space_id", "spaceId"),
        catalog_id: optionalPositiveInt(args, "catalog_id", "catalogId"),
        keyword: optionalString(args, "keyword") ?? optionalString(args, "q"),
        kind: optionalString(args, "kind"),
        page: optionalPositiveInt(args, "page"),
        pageSize: optionalPositiveInt(args, "page_size", "pageSize"),
      }),
  },
  {
    definition: {
      name: "inkmate_get_knowledge_card",
      title: "获取知识卡片详情",
      description: "按 ID 读取单张知识卡片的完整正文、分段 segments、前置依赖 prerequisites、后继关联 dependents 及版本号 revision。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1, description: "知识卡片 ID（必填）" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) => client.getKnowledgeCard(requiredPositiveInt(args, "id")),
  },
  {
    definition: {
      name: "inkmate_upsert_knowledge_card",
      title: "新建或更新知识卡片",
      description:
        "创建或更新一张同砚知识卡片：传入 id 时按字段增量更新（建议携带最新 revision 防止并发覆盖）；不传 id 时新建卡片（title 必填）。正文支持 [[卡片标题]] 双链。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "integer", minimum: 1, description: "卡片 ID；传入则更新已有卡片，省略则新建卡片" },
          revision: { type: "integer", minimum: 0, description: "乐观锁版本号（更新时建议先通过 get 获取后传入）" },
          title: { type: "string", minLength: 1, description: "卡片标题（新建时必填）" },
          space_id: { type: "integer", minimum: 1, description: "所属空间 ID（新建时推荐传入）" },
          catalog_id: { type: ["integer", "null"], minimum: 1, description: "所属知识目录 ID" },
          kind: { type: "string", description: "卡片类型（如 concept/theorem/formula/method/example/note）" },
          body: { type: "string", description: "卡片正文（Markdown + LaTeX + [[卡片标题]] 双链）" },
          summary: { type: "string", description: "一句话摘要" },
          kp_name: { type: "string", description: "关联知识点名称" },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handler: async (client, args) => {
      const id = optionalPositiveInt(args, "id");
      if (id !== undefined) {
        const patch: {
          revision?: number;
          title?: string;
          kind?: string;
          body?: string;
          summary?: string;
          kp_name?: string;
          catalog_id?: number | null;
        } = {};
        const revision = optionalNonNegativeInt(args, "revision");
        const title = optionalString(args, "title");
        const kind = optionalString(args, "kind");
        const body = optionalString(args, "body");
        const summary = optionalString(args, "summary");
        const kpName = optionalString(args, "kp_name");
        const catalogId = optionalNullablePositiveInt(args, "catalog_id");
        if (revision !== undefined) patch.revision = revision;
        if (title !== undefined) patch.title = title;
        if (kind !== undefined) patch.kind = kind;
        if (body !== undefined) patch.body = body;
        if (summary !== undefined) patch.summary = summary;
        if (kpName !== undefined) patch.kp_name = kpName;
        if (catalogId !== undefined) patch.catalog_id = catalogId;
        const result = await client.updateKnowledgeCard(id, patch);
        return { action: "updated", ...result };
      }

      const title = requiredNonEmptyString(args, "title");
      const spaceId = optionalPositiveInt(args, "space_id", "spaceId");
      const catalogId = optionalPositiveInt(args, "catalog_id", "catalogId");
      const kind = optionalString(args, "kind");
      const body = optionalString(args, "body");
      const summary = optionalString(args, "summary");
      const kpName = optionalString(args, "kp_name");
      const result = await client.createKnowledgeCard({
        title,
        space_id: spaceId,
        catalog_id: catalogId,
        kind,
        body,
        summary,
        kp_name: kpName,
      });
      return { action: "created", ...result };
    },
  },
  {
    definition: {
      name: "inkmate_list_favorites",
      title: "读取错题本与收藏",
      description:
        "获取当前账号的错题本（kind='wrong'）或收藏夹（kind='favorite'）列表；将 include_questions 设为 true 可一次拉取完整题目正文、答案与解析。",
      inputSchema: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["favorite", "wrong"],
            description: "筛选类型：wrong（错题本）或 favorite（收藏）；省略则返回全部",
          },
          include_questions: {
            type: "boolean",
            description: "是否内嵌返回完整题目对象，默认 false",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) => {
      const kind = optionalString(args, "kind");
      if (kind !== undefined && kind !== "favorite" && kind !== "wrong") {
        throw new ToolInputError("参数 kind 必须是 favorite 或 wrong");
      }
      return client.listFavorites({
        kind,
        include_questions: optionalBoolean(args, "include_questions"),
      });
    },
  },
  {
    definition: {
      name: "inkmate_list_vocab",
      title: "读取云端英语生词本",
      description:
        "检索或增量拉取当前账号的同砚云端英语生词本，支持按更新时间 updated_since、掌握状态 mastered 与关键词 q 筛选。",
      inputSchema: {
        type: "object",
        properties: {
          updated_since: { type: "string", description: "ISO 8601 时间戳，仅返回该时间后变更的词条" },
          include_deleted: { type: "boolean", description: "是否包含已软删除的墓碑记录（增量同步用）" },
          mastered: { type: "boolean", description: "按是否已掌握筛选（true/false）" },
          q: { type: "string", description: "按词头或中文释义模糊检索" },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "最大返回条数" },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.listVocab({
        updated_since: optionalString(args, "updated_since"),
        include_deleted: optionalBoolean(args, "include_deleted"),
        mastered: optionalBoolean(args, "mastered"),
        q: optionalString(args, "q"),
        limit: optionalPositiveInt(args, "limit"),
      }),
  },
  {
    definition: {
      name: "inkmate_upsert_vocab",
      title: "收录或更新英语生词",
      description: "向同砚云端英语生词本幂等写入或更新一个词条（按 headword 唯一键更新）。",
      inputSchema: {
        type: "object",
        properties: {
          headword: { type: "string", minLength: 1, description: "标准词头（必填，唯一键，如 derivative）" },
          meaning_zh: { type: "string", minLength: 1, description: "中文释义（必填）" },
          word: { type: "string", description: "语境原形/变形词（可选）" },
          phonetic_uk: { type: "string", description: "英式音标（可选）" },
          phonetic_us: { type: "string", description: "美式音标（可选）" },
          pos: { type: "string", description: "词性（如 n./v./adj.）" },
          collocations: { type: "array", items: { type: "string" }, description: "常见搭配列表" },
          level_tags: { type: "array", items: { type: "string" }, description: "考纲/难度标签（如 高考/四级/考研/雅思）" },
          context_sentence: { type: "string", description: "语境原句" },
          ai_note: { type: "string", description: "记忆法、熟词生义或辨析笔记" },
          mastered: { type: "boolean", description: "是否标记为已掌握" },
        },
        required: ["headword", "meaning_zh"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: (client, args) => {
      const payload: UpsertVocabPayload = {
        headword: requiredNonEmptyString(args, "headword"),
        meaning_zh: requiredNonEmptyString(args, "meaning_zh"),
      };
      const word = optionalString(args, "word");
      const phoneticUk = optionalString(args, "phonetic_uk");
      const phoneticUs = optionalString(args, "phonetic_us");
      const pos = optionalString(args, "pos");
      const collocations = optionalStringArray(args, "collocations");
      const levelTags = optionalStringArray(args, "level_tags");
      const contextSentence = optionalString(args, "context_sentence");
      const aiNote = optionalString(args, "ai_note");
      const mastered = optionalBoolean(args, "mastered");

      if (word !== undefined) payload.word = word;
      if (phoneticUk !== undefined) payload.phonetic_uk = phoneticUk;
      if (phoneticUs !== undefined) payload.phonetic_us = phoneticUs;
      if (pos !== undefined) payload.pos = pos;
      if (collocations !== undefined) payload.collocations = collocations;
      if (levelTags !== undefined) payload.level_tags = levelTags;
      if (contextSentence !== undefined) payload.context_sentence = contextSentence;
      if (aiNote !== undefined) payload.ai_note = aiNote;
      if (mastered !== undefined) payload.mastered = mastered;

      return client.upsertVocab(payload);
    },
  },
  {
    definition: {
      name: "inkmate_export_docx",
      title: "导出题目为 Word (.docx)",
      description:
        "将指定题目 ID 列表导出为带原生可编辑 Word 公式（OMML）的 .docx 文件。传入 output_path 时直接写入本地磁盘；省略 output_path 时返回字节大小、SHA-256 摘要与 base64 内容。",
      inputSchema: {
        type: "object",
        properties: {
          question_ids: {
            type: "array",
            minItems: 1,
            items: { type: "integer", minimum: 1 },
            description: "待导出的题目 ID 列表（必填，按顺序排版）",
          },
          title: { type: "string", description: "Word 文档标题（可选）" },
          with_answer: { type: "boolean", description: "是否附带参考答案与解析（可选）" },
          allow_missing_assets: { type: "boolean", description: "配图缺失时是否允许降级导出（可选）" },
          output_path: {
            type: "string",
            minLength: 1,
            description: "本地保存路径（如 ./quiz.docx）；传入后直接写入本地文件，不传则返回 base64 摘要",
          },
        },
        required: ["question_ids"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handler: async (client, args) => {
      const questionIds = requiredPositiveIntArray(args, "question_ids");
      const title = optionalString(args, "title");
      const withAnswer = optionalBoolean(args, "with_answer");
      const allowMissingAssets = optionalBoolean(args, "allow_missing_assets");
      const outputPath = optionalString(args, "output_path")?.trim();

      const bytes = await client.exportDocx({
        question_ids: questionIds,
        title,
        with_answer: withAnswer,
        allow_missing_assets: allowMissingAssets,
      });
      const sha256 = createHash("sha256").update(bytes).digest("hex");

      if (outputPath) {
        const resolved = path.resolve(outputPath);
        mkdirSync(path.dirname(resolved), { recursive: true });
        writeFileSync(resolved, bytes);
        return {
          saved: true,
          output_path: resolved,
          bytes: bytes.byteLength,
          sha256,
          title: title ?? "",
          question_ids: questionIds,
          question_count: questionIds.length,
          with_answer: withAnswer ?? false,
        };
      }

      return {
        saved: false,
        bytes: bytes.byteLength,
        sha256,
        mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        title: title ?? "",
        question_ids: questionIds,
        question_count: questionIds.length,
        with_answer: withAnswer ?? false,
        docx_base64: Buffer.from(bytes).toString("base64"),
      };
    },
  },
  {
    definition: {
      name: "inkmate_create_share",
      title: "创建题单在线分享链接",
      description: "将一组题目生成可在线浏览/练习的同砚分享链接，可配置分享标题与有效期天数。",
      inputSchema: {
        type: "object",
        properties: {
          question_ids: {
            type: "array",
            minItems: 1,
            items: { type: "integer", minimum: 1 },
            description: "待分享的题目 ID 列表（必填）",
          },
          title: { type: "string", description: "分享页面标题（可选）" },
          expires_in_days: {
            type: ["integer", "null"],
            minimum: 1,
            description: "分享链接有效期（天数）；传 null 或省略表示按服务端默认策略",
          },
        },
        required: ["question_ids"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handler: (client, args) =>
      client.createShare({
        question_ids: requiredPositiveIntArray(args, "question_ids"),
        title: optionalString(args, "title"),
        expires_in_days: optionalNullablePositiveInt(args, "expires_in_days"),
      }),
  },
];

const TOOL_MAP = new Map<string, ToolEntry>(TOOL_ENTRIES.map((entry) => [entry.definition.name, entry]));

export function listTools(): McpToolDefinition[] {
  return TOOL_ENTRIES.map((entry) => entry.definition);
}

export function hasTool(name: string): boolean {
  return TOOL_MAP.has(name);
}

export async function callTool(
  client: InkmateClient,
  name: string,
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  const entry = TOOL_MAP.get(name);
  if (!entry) {
    throw new ToolInputError(`未知工具：${name}`);
  }
  try {
    const args = asRecord(rawArgs);
    const data = await entry.handler(client, args);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  } catch (error) {
    if (error instanceof InkmateApiError) {
      const detail = {
        error: error.code,
        status: error.status,
        message: error.message,
        ...(error.scope ? { required_scope: error.scope } : {}),
        ...(error.retryAfter !== undefined ? { retry_after_seconds: error.retryAfter } : {}),
      };
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(detail, null, 2) }],
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "tool_execution_error", message }, null, 2) }],
    };
  }
}

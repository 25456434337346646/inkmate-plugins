// @inkmate/mcp-server 资源（Resources）与提示词模板（Prompts）定义。

import type { InkmateClient } from "@inkmate/sdk";

export interface McpResourceDefinition {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

export interface McpResourceContents {
  uri: string;
  mimeType: string;
  text: string;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  title: string;
  description: string;
  arguments: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: {
    type: "text";
    text: string;
  };
}

export interface McpPromptResult {
  description: string;
  messages: McpPromptMessage[];
}

interface ResourceEntry {
  definition: McpResourceDefinition;
  read: (client: InkmateClient) => Promise<unknown>;
}

interface PromptEntry {
  definition: McpPromptDefinition;
  build: (args: Record<string, string>) => McpPromptResult;
}

const RESOURCE_ENTRIES: readonly ResourceEntry[] = [
  {
    definition: {
      uri: "inkmate://spaces",
      name: "spaces",
      title: "同砚空间列表",
      description: "当前账号可访问的全部同砚空间（含空间 ID、公开/只读状态与学科领域画像 domain_profile_key）。",
      mimeType: "application/json",
    },
    read: (client) => client.listSpaces(),
  },
  {
    definition: {
      uri: "inkmate://mistakes",
      name: "mistakes",
      title: "同砚错题本",
      description: "当前账号错题本记录及对应完整题目正文、参考答案与解析。",
      mimeType: "application/json",
    },
    read: (client) => client.listFavorites({ kind: "wrong", include_questions: true }),
  },
  {
    definition: {
      uri: "inkmate://vocab",
      name: "vocab",
      title: "同砚云端英语生词本",
      description: "当前账号云端英语生词本词条列表（含英美音标、词性、释义、例句与掌握状态）。",
      mimeType: "application/json",
    },
    read: (client) => client.listVocab({ limit: 200 }),
  },
];

const PROMPT_ENTRIES: readonly PromptEntry[] = [
  {
    definition: {
      name: "create-quiz-from-mistakes",
      title: "从同砚错题本生成巩固练习卷",
      description: "从错题本筛选薄弱题（可选补充相似变式题），生成巩固练习卷并导出 .docx 或创建在线分享链接。",
      arguments: [
        {
          name: "topic",
          description: "聚焦的知识点、章节或学科关键词（可选，留空则覆盖全部错题）",
          required: false,
        },
        {
          name: "count",
          description: "目标题量（可选，默认 5 题）",
          required: false,
        },
        {
          name: "output_mode",
          description: "输出方式：share（生成同砚分享链接，默认）、docx（导出 Word 文件）或 markdown",
          required: false,
        },
      ],
    },
    build: (args) => {
      const topic = args.topic?.trim() || "全部薄弱知识点";
      const count = args.count?.trim() || "5";
      const outputMode = args.output_mode?.trim() || "share";
      return {
        description: "从同砚错题本抽取题目并生成巩固练习卷",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "请帮我基于同砚错题本整理一份针对性巩固练习卷：",
                `- 聚焦主题：${topic}`,
                `- 目标题量：${count} 题`,
                `- 交付形式：${outputMode}`,
                "",
                "请按以下步骤调用同砚 MCP 工具：",
                "1. 先调用 `inkmate_list_favorites`（`kind: \"wrong\"`, `include_questions: true`）或读取资源 `inkmate://mistakes` 获取错题清单。",
                "2. 按聚焦主题与错因笔记（`note`）筛选最具代表性的题目；若错题数不足目标题量，可调用 `inkmate_find_similar_questions` 补充同考点变式题。",
                "3. 为每道入选题目简述核心错因与复习提醒，并按由易到难排序。",
                "4. 根据交付形式输出结果：",
                "   - 若为 `share`：调用 `inkmate_create_share` 生成在线分享链接；",
                "   - 若为 `docx`：调用 `inkmate_export_docx`（附带答案与解析）导出 Word 文档；",
                "   - 若为 `markdown`：直接输出整理后的试卷与解析清单。",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },
  {
    definition: {
      name: "format-question-to-inkmate",
      title: "规范整理题目并查重入库",
      description: "将原始题目文本（OCR 草稿、讲义、多设问材料题）格式化为同砚标准 Markdown+LaTeX 结构，查重后写入指定目录。",
      arguments: [
        {
          name: "raw_text",
          description: "原始题目文本（必填，可包含题干、选项、答案、解析、小问等）",
          required: true,
        },
        {
          name: "subject",
          description: "学科画像（可选：math/chinese/english/physics/chemistry/biology/politics/history/geography）",
          required: false,
        },
        {
          name: "catalog_id",
          description: "目标目录 ID（可选；未指定时请先查空间与目录树确认）",
          required: false,
        },
      ],
    },
    build: (args) => {
      const rawText = args.raw_text?.trim();
      if (!rawText) {
        throw new Error("缺少必填参数 raw_text");
      }
      const subject = args.subject?.trim() || "按题干特征自动判断";
      const catalogHint = args.catalog_id?.trim()
        ? `目标目录 ID：${args.catalog_id.trim()}`
        : "未指定 catalog_id：请先调用 `inkmate_list_spaces` 和 `inkmate_get_catalog_tree` 找到合适的可写目录（若无则调用 `inkmate_create_catalog` 新建）。";
      return {
        description: "将原始题目规范整理为同砚标准格式并查重入库",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "请将下面的原始题目规范整理为同砚（Inkmate）标准结构并安全入库：",
                `- 学科画像：${subject}`,
                `- ${catalogHint}`,
                "",
                "格式与防错要求：",
                "1. 公式与单位：行内数学用 `$...$`，独立公式用 `$$...$$`，化学式用 `$\\ce{...}$`，物理量单位用 `$\\pu{...}$`；人文/英语普通正文和货币（如 `$50`）不要用 `$...$` 包裹。",
                "2. 富文本强调与挖空：波浪线 `~~文字~~`、着重号 `==文字==`、下划线 `++文字++`、材料引文行首 `> `；普通填空用 `____`，带题号挖空用 `__1__`（或 `___1___` 兼容样式，推荐 `__1__`）。",
                "3. 一材多题：拆分为 `sub_questions` 数组；解答/阅读用 `numbering_mode: \"grouped\"`，完形/七选五/语法填空用 `numbering_mode: \"continuous\"`。",
                "4. 学科动态块 `extra_blocks`：按需填写 `approach`（思路分析）、`commentary`（评注）、`scoring_rubric`（采分点）、`literary_translation`（白话译文）、`appreciation`（作品赏析/材料解读）、`language_notes`（词汇与长难句）。",
                "5. 查重优先：入库前必须先调用 `inkmate_find_similar_questions` 检查是否已有重复题；确认无重复后再调用 `inkmate_create_question` 入库。",
                "",
                "原始题目文本如下：",
                "```text",
                rawText,
                "```",
              ].join("\n"),
            },
          },
        ],
      };
    },
  },
];

const RESOURCE_MAP = new Map<string, ResourceEntry>(RESOURCE_ENTRIES.map((entry) => [entry.definition.uri, entry]));
const PROMPT_MAP = new Map<string, PromptEntry>(PROMPT_ENTRIES.map((entry) => [entry.definition.name, entry]));

export function listResources(): McpResourceDefinition[] {
  return RESOURCE_ENTRIES.map((entry) => entry.definition);
}

export function hasResource(uri: string): boolean {
  return RESOURCE_MAP.has(uri);
}

export async function readResource(client: InkmateClient, uri: string): Promise<McpResourceContents> {
  const entry = RESOURCE_MAP.get(uri);
  if (!entry) {
    throw new Error(`未知资源 URI：${uri}`);
  }
  const data = await entry.read(client);
  return {
    uri: entry.definition.uri,
    mimeType: entry.definition.mimeType,
    text: JSON.stringify(data, null, 2),
  };
}

export function listPrompts(): McpPromptDefinition[] {
  return PROMPT_ENTRIES.map((entry) => entry.definition);
}

export function hasPrompt(name: string): boolean {
  return PROMPT_MAP.has(name);
}

export function getPrompt(name: string, rawArgs: unknown): McpPromptResult {
  const entry = PROMPT_MAP.get(name);
  if (!entry) {
    throw new Error(`未知提示词：${name}`);
  }
  const normalized: Record<string, string> = {};
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
      if (v !== undefined && v !== null) {
        normalized[k] = String(v);
      }
    }
  }
  return entry.build(normalized);
}

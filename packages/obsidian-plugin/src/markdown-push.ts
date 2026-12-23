// Markdown 笔记推题入库：解析 Frontmatter 与 `# 题干 / ## 选项 / ## 答案 / ## 解析`（或 `---` 分隔）并推送至 POST /api/open/v1/questions。

import type { InkmateApiClient } from "./api-client.js";
import { parseFrontmatter, updateNoteFrontmatter } from "./frontmatter.js";
import type { CreateQuestionPayload, InkmateQuestion } from "./types.js";

const QUESTION_TYPE_ALIASES: Record<string, string> = {
  single: "single",
  choice: "single",
  single_choice: "single",
  mcq: "single",
  单选: "single",
  单选题: "single",
  选择: "single",
  选择题: "single",
  multiple: "multiple",
  multi: "multiple",
  multiple_choice: "multiple",
  多选: "multiple",
  多选题: "multiple",
  不定项: "multiple",
  judge: "judge",
  true_false: "judge",
  tf: "judge",
  判断: "judge",
  判断题: "judge",
  blank: "blank",
  fill: "blank",
  fill_blank: "blank",
  填空: "blank",
  填空题: "blank",
  proof: "proof",
  prove: "proof",
  证明: "proof",
  证明题: "proof",
  calc: "calc",
  calculation: "calc",
  计算: "calc",
  计算题: "calc",
  answer: "answer",
  essay: "answer",
  subjective: "answer",
  解答: "answer",
  解答题: "answer",
  简答: "answer",
  简答题: "answer",
};

export const QUESTION_FRONTMATTER_ORDER = [
  "inkmate_question_id",
  "catalog_id",
  "type",
  "type_label",
  "difficulty",
  "title",
  "number",
  "year",
  "knowledge",
  "tags",
  "source",
  "region",
] as const;

export interface ParsedMarkdownQuestion {
  existingQuestionId: number | null;
  catalogId: number | null;
  type: string;
  typeLabel?: string;
  difficulty: number;
  title?: string;
  number?: string;
  year?: number;
  stem: string;
  options: string[];
  answer: string;
  analysis: string;
  translation?: string;
  source?: string;
  region?: string;
  tags: string[];
  knowledge: string[];
}

export function normalizeQuestionType(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  return QUESTION_TYPE_ALIASES[key] ?? QUESTION_TYPE_ALIASES[raw.trim()];
}

function normalizeStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(/[,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function toPositiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function normalizeDifficulty(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 3;
  return Math.min(5, Math.max(1, Math.round(num)));
}

type SectionSlot = "stem" | "options" | "answer" | "analysis";

function classifyHeading(headingText: string): SectionSlot | null {
  const clean = headingText.trim().toLowerCase();
  if (/^(?:题干|题目|题目内容|stem|question)$/i.test(clean)) return "stem";
  if (/^(?:选项|候选项|options?)$/i.test(clean)) return "options";
  if (/^(?:答案|参考答案|标准答案|answer)$/i.test(clean)) return "answer";
  if (/^(?:解析|答案解析|解答|详解|思路|analysis|solution|explanation)$/i.test(clean)) return "analysis";
  return null;
}

function parseOptionLines(rawBlock: string): string[] {
  const lines = rawBlock
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const options: string[] = [];
  for (const line of lines) {
    // 兼容 `- A. xxx`, `* B、xxx`, `A. xxx`, `(C) xxx`, `- xxx`
    const cleaned = line
      .replace(/^[-*+]\s+/, "")
      .replace(/^\(?[A-Ha-h]\)?[.\u3001)）]\s*/, "")
      .trim();
    if (cleaned) options.push(cleaned);
  }
  return options;
}

function looksLikeOptionsBlock(rawBlock: string): boolean {
  const lines = rawBlock
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  let optionLikeCount = 0;
  for (const line of lines) {
    if (/^(?:[-*+]\s+)?\(?[A-Ha-h]\)?[.\u3001)）]\s+\S/.test(line)) {
      optionLikeCount += 1;
    }
  }
  return optionLikeCount >= 2 && optionLikeCount >= Math.ceil(lines.length * 0.6);
}

function splitByHorizontalRule(body: string): string[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const parts: string[] = [];
  let current: string[] = [];
  let inFence: string | null = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
    }
    if (!inFence && /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      parts.push(current.join("\n").trim());
      current = [];
      continue;
    }
    current.push(line);
  }
  parts.push(current.join("\n").trim());
  return parts.filter((part, idx) => part.length > 0 || idx === 0);
}

function extractTrailingInlineOptions(stemText: string): { stem: string; options: string[] } {
  const lines = stemText.replace(/\r\n/g, "\n").split("\n");
  const optionStartIndices: number[] = [];
  let idx = lines.length - 1;
  while (idx >= 0 && !lines[idx].trim()) idx -= 1;

  while (idx >= 0) {
    const line = lines[idx].trim();
    if (/^(?:[-*+]\s+)?\(?[A-Ha-h]\)?[.\u3001)）]\s+\S/.test(line)) {
      optionStartIndices.unshift(idx);
      idx -= 1;
    } else {
      break;
    }
  }

  if (optionStartIndices.length >= 2) {
    const firstOptIdx = optionStartIndices[0];
    const stemPart = lines.slice(0, firstOptIdx).join("\n").trim();
    const optBlock = lines.slice(firstOptIdx).join("\n").trim();
    if (stemPart) {
      return {
        stem: stemPart,
        options: parseOptionLines(optBlock),
      };
    }
  }
  return { stem: stemText.trim(), options: [] };
}

/**
 * 解析 Markdown 题目笔记（同时兼容显式标题分段与 `---` 简易分隔格式）。
 */
export function parseQuestionFromMarkdown(
  markdown: string,
  defaults: { defaultCatalogId?: number | null } = {},
): ParsedMarkdownQuestion {
  const { data, body } = parseFrontmatter(markdown);

  const normalizedBody = body.replace(/\r\n/g, "\n").trim();
  const lines = normalizedBody.split("\n");

  const sections: Record<SectionSlot, string[]> = {
    stem: [],
    options: [],
    answer: [],
    analysis: [],
  };

  let activeSlot: SectionSlot | null = null;
  let foundExplicitHeading = false;
  let inFence: string | null = null;
  const leadingLines: string[] = [];

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
    }

    if (!inFence) {
      const headingMatch = line.match(/^#{1,3}\s+(.+?)\s*#*$/);
      if (headingMatch) {
        const slot = classifyHeading(headingMatch[1]);
        if (slot) {
          foundExplicitHeading = true;
          activeSlot = slot;
          continue;
        }
      }
    }

    if (activeSlot) {
      sections[activeSlot].push(line);
    } else {
      leadingLines.push(line);
    }
  }

  let stem = "";
  let options: string[] = [];
  let answer = "";
  let analysis = "";

  if (foundExplicitHeading) {
    stem = sections.stem.join("\n").trim() || leadingLines.join("\n").trim();
    const optionsRaw = sections.options.join("\n").trim();
    options = optionsRaw ? parseOptionLines(optionsRaw) : [];
    answer = sections.answer.join("\n").trim();
    analysis = sections.analysis.join("\n").trim();
  } else {
    // 简易 `---` 分隔格式：题干 --- [选项 ---] 答案 --- 解析
    const parts = splitByHorizontalRule(normalizedBody);
    stem = (parts[0] ?? "").trim();
    if (parts.length === 2) {
      answer = parts[1].trim();
    } else if (parts.length === 3) {
      if (looksLikeOptionsBlock(parts[1])) {
        options = parseOptionLines(parts[1]);
        answer = parts[2].trim();
      } else {
        answer = parts[1].trim();
        analysis = parts[2].trim();
      }
    } else if (parts.length >= 4) {
      if (looksLikeOptionsBlock(parts[1])) {
        options = parseOptionLines(parts[1]);
        answer = parts[2].trim();
        analysis = parts.slice(3).join("\n\n---\n\n").trim();
      } else {
        answer = parts[1].trim();
        analysis = parts.slice(2).join("\n\n---\n\n").trim();
      }
    }
  }

  // 若未单独写 `## 选项` 但题干末尾包含连续 `A. / B. / C. / D.` 选项行，自动拆出
  if (options.length === 0 && stem) {
    const extracted = extractTrailingInlineOptions(stem);
    if (extracted.options.length >= 2) {
      stem = extracted.stem;
      options = extracted.options;
    }
  }

  const explicitType = normalizeQuestionType(data.type);
  let inferredType = explicitType;
  if (!inferredType) {
    if (options.length > 0) {
      const letters = answer.replace(/[^A-Ha-h]/g, "").toUpperCase();
      inferredType = new Set(letters.split("")).size > 1 ? "multiple" : "single";
    } else {
      inferredType = "answer";
    }
  }

  const yearRaw = toPositiveInt(data.year);

  return {
    existingQuestionId: toPositiveInt(data.inkmate_question_id),
    catalogId: toPositiveInt(data.catalog_id) ?? defaults.defaultCatalogId ?? null,
    type: inferredType,
    typeLabel: typeof data.type_label === "string" && data.type_label.trim() ? data.type_label.trim() : undefined,
    difficulty: normalizeDifficulty(data.difficulty),
    title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : undefined,
    number: typeof data.number === "string" && data.number.trim() ? data.number.trim() : undefined,
    year: yearRaw ?? undefined,
    stem,
    options,
    answer,
    analysis,
    translation: typeof data.translation === "string" && data.translation.trim() ? data.translation.trim() : undefined,
    source: typeof data.source === "string" && data.source.trim() ? data.source.trim() : undefined,
    region: typeof data.region === "string" && data.region.trim() ? data.region.trim() : undefined,
    tags: normalizeStringArray(data.tags),
    knowledge: normalizeStringArray(data.knowledge),
  };
}

export interface PushMarkdownQuestionResult {
  status: "created" | "already_pushed";
  questionId: number;
  question?: InkmateQuestion;
  updatedMarkdown: string;
}

/**
 * 解析当前 Markdown 笔记并推送至 `POST /api/open/v1/questions`，成功后将 `inkmate_question_id` 写回 Frontmatter 防重复推送。
 */
export async function pushMarkdownQuestion(
  client: InkmateApiClient,
  markdown: string,
  options: {
    defaultCatalogId?: number | null;
    force?: boolean;
  } = {},
): Promise<PushMarkdownQuestionResult> {
  const parsed = parseQuestionFromMarkdown(markdown, {
    defaultCatalogId: options.defaultCatalogId,
  });

  if (parsed.existingQuestionId !== null && !options.force) {
    return {
      status: "already_pushed",
      questionId: parsed.existingQuestionId,
      updatedMarkdown: markdown,
    };
  }

  if (!parsed.stem) {
    throw new Error("未解析到题干内容：请使用 `# 题干` 分段或直接书写题干正文后重试");
  }
  if (!parsed.catalogId || parsed.catalogId <= 0) {
    throw new Error("缺少目标目录 catalog_id：请在笔记 Frontmatter 中填写 `catalog_id` 或在插件设置中配置默认推题目录");
  }

  const payload: CreateQuestionPayload = {
    catalog_id: parsed.catalogId,
    type: parsed.type,
    type_label: parsed.typeLabel,
    difficulty: parsed.difficulty,
    title: parsed.title,
    number: parsed.number,
    year: parsed.year,
    stem: parsed.stem,
    options: parsed.options.length > 0 ? parsed.options : undefined,
    answer: parsed.answer || undefined,
    analysis: parsed.analysis || undefined,
    translation: parsed.translation,
    source: parsed.source,
    region: parsed.region,
    tags: parsed.tags.length > 0 ? parsed.tags : undefined,
    knowledge: parsed.knowledge.length > 0 ? parsed.knowledge : undefined,
  };

  const { question } = await client.createQuestion(payload);
  const updatedMarkdown = updateNoteFrontmatter(
    markdown,
    { inkmate_question_id: question.id },
    QUESTION_FRONTMATTER_ORDER,
  );

  return {
    status: "created",
    questionId: question.id,
    question,
    updatedMarkdown,
  };
}

// 题目嵌入渲染器（```inkmate-question 代码块 + 行内 [[tiku:123]] 解析）与「插入同砚题目」检索弹窗。

import type { InkmateApiClient } from "./api-client.js";
import type {
  ObsidianApp,
  ObsidianComponent,
  ObsidianMarkdownRendererLike,
  ObsidianModalBase,
  ObsidianModuleApi,
} from "./obsidian-types.js";
import type { InkmateQuestion, InkmateSpace } from "./types.js";

const QUESTION_TYPE_LABELS: Record<string, string> = {
  single: "单选题",
  multiple: "多选题",
  judge: "判断题",
  blank: "填空题",
  proof: "证明题",
  calc: "计算题",
  answer: "解答题",
};

const OPTION_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export interface QuestionBlockQuery {
  ids: number[];
  keyword?: string;
  spaceId?: number;
  limit: number;
  openAnswer: boolean;
}

export interface InlineTikuReference {
  raw: string;
  questionId: number;
  alias?: string;
  start: number;
  end: number;
}

export interface ResolvedQuestionBlock {
  query: QuestionBlockQuery;
  questions: InkmateQuestion[];
  errors: string[];
}

export class QuestionCache {
  private readonly entries = new Map<number, { question: InkmateQuestion; expiresAt: number }>();
  private readonly ttlMs: number;

  constructor(ttlMs = 5 * 60_000) {
    this.ttlMs = ttlMs;
  }

  get(id: number): InkmateQuestion | null {
    const hit = this.entries.get(id);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      this.entries.delete(id);
      return null;
    }
    return hit.question;
  }

  set(question: InkmateQuestion): void {
    this.entries.set(question.id, {
      question,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }
}

export function getQuestionTypeLabel(question: Pick<InkmateQuestion, "type" | "type_label">): string {
  if (question.type_label && question.type_label.trim()) {
    return question.type_label.trim();
  }
  return QUESTION_TYPE_LABELS[question.type] ?? "题目";
}

export function formatDifficultyStars(difficulty: number): string {
  const clamped = Math.min(5, Math.max(1, Math.round(Number.isFinite(difficulty) ? difficulty : 3)));
  return "★".repeat(clamped) + "☆".repeat(5 - clamped);
}

function parseIdList(raw: string): number[] {
  const cleaned = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  const ids: number[] = [];
  for (const part of cleaned.split(/[\s,，]+/)) {
    const token = part.trim().replace(/^#/, "");
    if (!token) continue;
    const num = Number(token);
    if (Number.isInteger(num) && num > 0 && !ids.includes(num)) {
      ids.push(num);
    }
  }
  return ids;
}

/**
 * 解析 ```inkmate-question 代码块配置（支持 `id: 123`、`ids: 1, 2`、`keyword: ...`、`limit: 3`、`show_answer: true`）。
 */
export function parseQuestionBlockSource(source: string): QuestionBlockQuery {
  const query: QuestionBlockQuery = {
    ids: [],
    limit: 3,
    openAnswer: false,
  };

  const trimmed = source.trim();
  if (!trimmed) return query;

  // 支持直接写纯数字，如 ```inkmate-question\n123\n```
  if (/^#?\d+$/.test(trimmed)) {
    const id = Number(trimmed.replace(/^#/, ""));
    if (Number.isInteger(id) && id > 0) query.ids.push(id);
    return query;
  }

  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const sep = line.indexOf(":");
    if (sep < 0) {
      // 未写 key 时：纯数字当 id，其余当 keyword
      if (/^#?\d+$/.test(line)) {
        const id = Number(line.replace(/^#/, ""));
        if (Number.isInteger(id) && id > 0 && !query.ids.includes(id)) query.ids.push(id);
      } else if (!query.keyword) {
        query.keyword = line;
      }
      continue;
    }

    const key = line.slice(0, sep).trim().toLowerCase();
    const value = line.slice(sep + 1).trim().replace(/^["']|["']$/g, "");
    if (!value) continue;

    if (key === "id" || key === "ids" || key === "question_id") {
      for (const id of parseIdList(value)) {
        if (!query.ids.includes(id)) query.ids.push(id);
      }
    } else if (key === "keyword" || key === "q" || key === "query" || key === "search") {
      query.keyword = value;
    } else if (key === "space_id" || key === "space") {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0) query.spaceId = n;
    } else if (key === "limit" || key === "count" || key === "page_size") {
      const n = Number(value);
      if (Number.isInteger(n) && n > 0) query.limit = Math.min(10, Math.max(1, n));
    } else if (key === "show_answer" || key === "open" || key === "expand") {
      query.openAnswer = value.toLowerCase() === "true" || value === "1";
    } else if (key === "collapsed") {
      query.openAnswer = value.toLowerCase() === "false" || value === "0";
    }
  }

  return query;
}

/**
 * 解析 Markdown 正文中的行内 `[[tiku:123]]` 或 `[[tiku:123|别名]]` 引用（自动忽略围栏代码块与行内代码）。
 */
export function parseInlineTikuReferences(markdown: string): InlineTikuReference[] {
  const refs: InlineTikuReference[] = [];
  const excludedRanges: Array<[number, number]> = [];

  // 标记围栏代码块与行内代码区间，避免误识别代码示例中的 [[tiku:123]]
  const fenceRegex = /(^|\n)(```+|~~~+)[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRegex.exec(markdown)) !== null) {
    excludedRanges.push([m.index, m.index + m[0].length]);
  }
  const inlineCodeRegex = /`[^`\n]+`/g;
  while ((m = inlineCodeRegex.exec(markdown)) !== null) {
    excludedRanges.push([m.index, m.index + m[0].length]);
  }

  const isExcluded = (pos: number): boolean =>
    excludedRanges.some(([start, end]) => pos >= start && pos < end);

  const refRegex = /\[\[tiku:(\d+)(?:\|([^\]\n]+))?\]\]/gi;
  while ((m = refRegex.exec(markdown)) !== null) {
    if (isExcluded(m.index)) continue;
    const questionId = Number(m[1]);
    if (!Number.isInteger(questionId) || questionId <= 0) continue;
    refs.push({
      raw: m[0],
      questionId,
      alias: m[2]?.trim() || undefined,
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return refs;
}

export function extractTikuQuestionIds(markdown: string): number[] {
  const ids: number[] = [];
  for (const ref of parseInlineTikuReferences(markdown)) {
    if (!ids.includes(ref.questionId)) ids.push(ref.questionId);
  }
  return ids;
}

export function formatInlineTikuReference(questionId: number, alias?: string): string {
  return alias?.trim() ? `[[tiku:${questionId}|${alias.trim()}]]` : `[[tiku:${questionId}]]`;
}

export function formatQuestionCodeBlock(questionId: number): string {
  return ["```inkmate-question", `id: ${questionId}`, "```"].join("\n");
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatOptionLabelAndText(rawOption: string, index: number): { label: string; text: string } {
  const trimmed = rawOption.trim();
  const prefixed = trimmed.match(/^\(?([A-Ha-h])\)?[.\u3001)）]\s*(.*)$/);
  if (prefixed) {
    return {
      label: `${prefixed[1].toUpperCase()}.`,
      text: prefixed[2],
    };
  }
  const letter = OPTION_LETTERS[index] ?? String(index + 1);
  return { label: `${letter}.`, text: trimmed };
}

/**
 * 渲染题目为自包含 HTML 字符串（含题干、选项与 `<details><summary>查看答案与解析</summary>...</details>`）。
 */
export function renderQuestionCardHtml(
  question: InkmateQuestion,
  options: { openAnswer?: boolean } = {},
): string {
  const typeLabel = getQuestionTypeLabel(question);
  const diffStars = formatDifficultyStars(question.difficulty);
  const sourceParts = [question.year ? `${question.year}` : "", question.region, question.source].filter(Boolean);
  const sourceText = sourceParts.join(" · ");

  const optionsHtml =
    question.options && question.options.length > 0
      ? `<ol class="inkmate-question-options">${question.options
          .map((opt, idx) => {
            const { label, text } = formatOptionLabelAndText(opt, idx);
            return `<li class="inkmate-question-option"><span class="inkmate-question-option-label">${escapeHtml(
              label,
            )}</span><span class="inkmate-question-option-text">${escapeHtml(text)}</span></li>`;
          })
          .join("")}</ol>`
      : "";

  const subQuestionsHtml =
    question.sub_questions && question.sub_questions.length > 0
      ? `<div class="inkmate-question-subquestions">${question.sub_questions
          .map((sq, idx) => {
            const num = sq.number || `(${idx + 1})`;
            return `<div class="inkmate-subquestion-item"><strong>${escapeHtml(num)}</strong> ${escapeHtml(
              sq.stem,
            )}</div>`;
          })
          .join("")}</div>`
      : "";

  const answerText = question.answer?.trim() || "暂无参考答案";
  const analysisText = question.analysis?.trim() || "暂无详细解析";
  const openAttr = options.openAnswer ? " open" : "";

  const metaChips = [
    ...(question.knowledge ?? []).map((kp) => `<span class="inkmate-meta-chip">知识点：${escapeHtml(kp)}</span>`),
    ...(question.tags ?? []).map((tag) => `<span class="inkmate-meta-chip">#${escapeHtml(tag)}</span>`),
  ];
  const metaHtml = metaChips.length > 0 ? `<div class="inkmate-question-meta">${metaChips.join("")}</div>` : "";

  return [
    `<div class="inkmate-question-card" data-question-id="${question.id}">`,
    `<div class="inkmate-question-header">`,
    `<span class="inkmate-question-badge">${escapeHtml(typeLabel)}</span>`,
    `<span class="inkmate-question-id">#${question.id}</span>`,
    `<span class="inkmate-question-difficulty">难度 ${diffStars}</span>`,
    sourceText ? `<span class="inkmate-question-source">${escapeHtml(sourceText)}</span>` : "",
    `</div>`,
    `<div class="inkmate-question-stem">${escapeHtml(question.stem)}</div>`,
    optionsHtml,
    subQuestionsHtml,
    `<details class="inkmate-answer-details"${openAttr}>`,
    `<summary>查看答案与解析</summary>`,
    `<div class="inkmate-answer-body">`,
    `<div class="inkmate-answer-section"><span class="inkmate-section-label">答案：</span>${escapeHtml(answerText)}</div>`,
    `<div class="inkmate-analysis-section"><span class="inkmate-section-label">解析：</span>${escapeHtml(analysisText)}</div>`,
    `</div>`,
    `</details>`,
    metaHtml,
    `</div>`,
  ].join("");
}

/**
 * 通过 Open API v1 拉取代码块指定的题目（支持单/多 ID 精确拉取与关键词检索，并支持缓存）。
 */
export async function resolveQuestionBlock(
  client: InkmateApiClient,
  source: string,
  cache?: QuestionCache,
): Promise<ResolvedQuestionBlock> {
  const query = parseQuestionBlockSource(source);
  const questions: InkmateQuestion[] = [];
  const errors: string[] = [];

  if (query.ids.length === 0 && !query.keyword) {
    errors.push("请在 inkmate-question 代码块中指定 `id: 题目编号` 或 `keyword: 关键词`");
    return { query, questions, errors };
  }

  for (const id of query.ids) {
    const cached = cache?.get(id);
    if (cached) {
      questions.push(cached);
      continue;
    }
    try {
      const { question } = await client.getQuestion(id);
      cache?.set(question);
      questions.push(question);
    } catch (error) {
      errors.push(`题目 #${id} 加载失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (query.keyword) {
    try {
      const res = await client.listQuestions({
        keyword: query.keyword,
        space_id: query.spaceId,
        page: 1,
        pageSize: query.limit,
      });
      for (const item of res.items) {
        cache?.set(item);
        if (!questions.some((q) => q.id === item.id)) {
          questions.push(item);
        }
      }
    } catch (error) {
      errors.push(`关键词「${query.keyword}」检索失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { query, questions, errors };
}

async function renderMarkdownFragment(
  targetEl: HTMLElement,
  markdown: string,
  options: {
    app?: ObsidianApp;
    markdownRenderer?: ObsidianMarkdownRendererLike;
    sourcePath?: string;
    component?: ObsidianComponent;
  },
): Promise<void> {
  const renderer = options.markdownRenderer;
  if (renderer?.render && options.app && options.component) {
    await renderer.render(options.app, markdown, targetEl, options.sourcePath ?? "", options.component);
    return;
  }
  if (renderer?.renderMarkdown && options.component) {
    await renderer.renderMarkdown(markdown, targetEl, options.sourcePath ?? "", options.component);
    return;
  }
  targetEl.textContent = markdown;
}

/**
 * 将题目卡片渲染到 Obsidian DOM 容器中（在 Obsidian 中优先使用 `MarkdownRenderer` 渲染 LaTeX 公式与 Markdown）。
 */
export async function renderQuestionIntoElement(
  containerEl: HTMLElement,
  question: InkmateQuestion,
  options: {
    openAnswer?: boolean;
    app?: ObsidianApp;
    markdownRenderer?: ObsidianMarkdownRendererLike;
    sourcePath?: string;
    component?: ObsidianComponent;
  } = {},
): Promise<HTMLElement> {
  const doc = containerEl.ownerDocument;
  const cardEl = doc.createElement("div");
  cardEl.className = "inkmate-question-card";
  cardEl.setAttribute("data-question-id", String(question.id));

  const headerEl = doc.createElement("div");
  headerEl.className = "inkmate-question-header";

  const badgeEl = doc.createElement("span");
  badgeEl.className = "inkmate-question-badge";
  badgeEl.textContent = getQuestionTypeLabel(question);
  headerEl.appendChild(badgeEl);

  const idEl = doc.createElement("span");
  idEl.className = "inkmate-question-id";
  idEl.textContent = `#${question.id}`;
  headerEl.appendChild(idEl);

  const diffEl = doc.createElement("span");
  diffEl.className = "inkmate-question-difficulty";
  diffEl.textContent = `难度 ${formatDifficultyStars(question.difficulty)}`;
  headerEl.appendChild(diffEl);

  const sourceParts = [question.year ? `${question.year}` : "", question.region, question.source].filter(Boolean);
  if (sourceParts.length > 0) {
    const sourceEl = doc.createElement("span");
    sourceEl.className = "inkmate-question-source";
    sourceEl.textContent = sourceParts.join(" · ");
    headerEl.appendChild(sourceEl);
  }
  cardEl.appendChild(headerEl);

  const stemEl = doc.createElement("div");
  stemEl.className = "inkmate-question-stem";
  await renderMarkdownFragment(stemEl, question.stem || "", options);
  cardEl.appendChild(stemEl);

  if (question.options && question.options.length > 0) {
    const listEl = doc.createElement("ol");
    listEl.className = "inkmate-question-options";
    for (let i = 0; i < question.options.length; i += 1) {
      const { label, text } = formatOptionLabelAndText(question.options[i], i);
      const li = doc.createElement("li");
      li.className = "inkmate-question-option";
      const labelEl = doc.createElement("span");
      labelEl.className = "inkmate-question-option-label";
      labelEl.textContent = label;
      const textEl = doc.createElement("span");
      textEl.className = "inkmate-question-option-text";
      await renderMarkdownFragment(textEl, text, options);
      li.appendChild(labelEl);
      li.appendChild(textEl);
      listEl.appendChild(li);
    }
    cardEl.appendChild(listEl);
  }

  if (question.sub_questions && question.sub_questions.length > 0) {
    const subWrap = doc.createElement("div");
    subWrap.className = "inkmate-question-subquestions";
    for (let i = 0; i < question.sub_questions.length; i += 1) {
      const sq = question.sub_questions[i];
      const itemEl = doc.createElement("div");
      itemEl.className = "inkmate-subquestion-item";
      await renderMarkdownFragment(itemEl, `**${sq.number || `(${i + 1})`}** ${sq.stem}`, options);
      subWrap.appendChild(itemEl);
    }
    cardEl.appendChild(subWrap);
  }

  const detailsEl = doc.createElement("details");
  detailsEl.className = "inkmate-answer-details";
  if (options.openAnswer) detailsEl.setAttribute("open", "");
  const summaryEl = doc.createElement("summary");
  summaryEl.textContent = "查看答案与解析";
  detailsEl.appendChild(summaryEl);

  const answerBodyEl = doc.createElement("div");
  answerBodyEl.className = "inkmate-answer-body";

  const answerSectionEl = doc.createElement("div");
  answerSectionEl.className = "inkmate-answer-section";
  const answerLabelEl = doc.createElement("span");
  answerLabelEl.className = "inkmate-section-label";
  answerLabelEl.textContent = "答案：";
  answerSectionEl.appendChild(answerLabelEl);
  const answerContentEl = doc.createElement("div");
  await renderMarkdownFragment(answerContentEl, question.answer?.trim() || "暂无参考答案", options);
  answerSectionEl.appendChild(answerContentEl);
  answerBodyEl.appendChild(answerSectionEl);

  const analysisSectionEl = doc.createElement("div");
  analysisSectionEl.className = "inkmate-analysis-section";
  const analysisLabelEl = doc.createElement("span");
  analysisLabelEl.className = "inkmate-section-label";
  analysisLabelEl.textContent = "解析：";
  analysisSectionEl.appendChild(analysisLabelEl);
  const analysisContentEl = doc.createElement("div");
  await renderMarkdownFragment(analysisContentEl, question.analysis?.trim() || "暂无详细解析", options);
  analysisSectionEl.appendChild(analysisContentEl);
  answerBodyEl.appendChild(analysisSectionEl);

  detailsEl.appendChild(answerBodyEl);
  cardEl.appendChild(detailsEl);

  const chips = [
    ...(question.knowledge ?? []).map((kp) => `知识点：${kp}`),
    ...(question.tags ?? []).map((tag) => `#${tag}`),
  ];
  if (chips.length > 0) {
    const metaEl = doc.createElement("div");
    metaEl.className = "inkmate-question-meta";
    for (const label of chips) {
      const chipEl = doc.createElement("span");
      chipEl.className = "inkmate-meta-chip";
      chipEl.textContent = label;
      metaEl.appendChild(chipEl);
    }
    cardEl.appendChild(metaEl);
  }

  containerEl.appendChild(cardEl);
  return cardEl;
}

export interface QuestionPickerCallbacks {
  getClient: () => InkmateApiClient;
  onSelect: (insertedText: string, question: InkmateQuestion) => void;
}

/**
 * 构建「插入同砚题目」检索弹窗类（通过注入 Obsidian API 构造，保持纯模块可测与零 npm 依赖）。
 */
export function createQuestionPickerModalClass(obsidian: ObsidianModuleApi): new (
  app: ObsidianApp,
  callbacks: QuestionPickerCallbacks,
) => ObsidianModalBase {
  return class InkmateQuestionPickerModal extends obsidian.Modal {
    private readonly callbacks: QuestionPickerCallbacks;
    private spaces: InkmateSpace[] = [];
    private selectedSpaceId: number | undefined;
    private insertFormat: "block" | "inline" = "block";
    private debounceTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(app: ObsidianApp, callbacks: QuestionPickerCallbacks) {
      super(app);
      this.callbacks = callbacks;
    }

    override onOpen(): void {
      const { contentEl } = this;
      const doc = contentEl.ownerDocument;
      contentEl.innerHTML = "";
      contentEl.classList.add("inkmate-picker-modal");

      const heading = doc.createElement("h3");
      heading.textContent = "插入同砚题目";
      contentEl.appendChild(heading);

      const controls = doc.createElement("div");
      controls.className = "inkmate-picker-controls";

      const searchInput = doc.createElement("input");
      searchInput.type = "text";
      searchInput.className = "inkmate-picker-search";
      searchInput.placeholder = "输入关键词或题号（例如：洛必达 或 #123）...";
      controls.appendChild(searchInput);

      const spaceSelect = doc.createElement("select");
      spaceSelect.className = "inkmate-picker-select";
      const allOpt = doc.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "全部空间";
      spaceSelect.appendChild(allOpt);
      controls.appendChild(spaceSelect);

      const formatSelect = doc.createElement("select");
      formatSelect.className = "inkmate-picker-select";
      const optBlock = doc.createElement("option");
      optBlock.value = "block";
      optBlock.textContent = "嵌入卡片代码块";
      const optInline = doc.createElement("option");
      optInline.value = "inline";
      optInline.textContent = "行内 [[tiku:ID]]";
      formatSelect.appendChild(optBlock);
      formatSelect.appendChild(optInline);
      controls.appendChild(formatSelect);

      contentEl.appendChild(controls);

      const statusEl = doc.createElement("div");
      statusEl.className = "inkmate-picker-status";
      statusEl.textContent = "正在加载同砚题库...";
      contentEl.appendChild(statusEl);

      const listEl = doc.createElement("div");
      listEl.className = "inkmate-picker-list";
      contentEl.appendChild(listEl);

      const runSearch = async (rawQuery: string) => {
        statusEl.textContent = "正在检索题目...";
        listEl.innerHTML = "";
        try {
          const client = this.callbacks.getClient();
          const trimmed = rawQuery.trim();
          let items: InkmateQuestion[] = [];

          if (/^#?\d+$/.test(trimmed)) {
            const id = Number(trimmed.replace(/^#/, ""));
            const { question } = await client.getQuestion(id);
            items = [question];
          } else {
            const res = await client.listQuestions({
              space_id: this.selectedSpaceId,
              keyword: trimmed || undefined,
              page: 1,
              pageSize: 15,
            });
            items = res.items;
          }

          if (items.length === 0) {
            statusEl.textContent = "未找到匹配的题目，请更换关键词重试。";
            return;
          }

          statusEl.textContent = `共找到 ${items.length} 道题目，点击右侧按钮插入到当前光标处：`;
          for (const question of items) {
            const row = doc.createElement("div");
            row.className = "inkmate-picker-item";

            const rowHeader = doc.createElement("div");
            rowHeader.className = "inkmate-picker-item-header";
            const badge = doc.createElement("span");
            badge.className = "inkmate-question-badge";
            badge.textContent = getQuestionTypeLabel(question);
            const idSpan = doc.createElement("span");
            idSpan.className = "inkmate-question-id";
            idSpan.textContent = `#${question.id}`;
            const diffSpan = doc.createElement("span");
            diffSpan.textContent = formatDifficultyStars(question.difficulty);
            rowHeader.appendChild(badge);
            rowHeader.appendChild(idSpan);
            rowHeader.appendChild(diffSpan);
            if (question.source) {
              const srcSpan = doc.createElement("span");
              srcSpan.textContent = question.source;
              rowHeader.appendChild(srcSpan);
            }
            row.appendChild(rowHeader);

            const stemPreview = doc.createElement("div");
            stemPreview.className = "inkmate-picker-item-stem";
            const plainStem = (question.stem || "").replace(/\s+/g, " ").trim();
            stemPreview.textContent = plainStem.length > 140 ? `${plainStem.slice(0, 140)}…` : plainStem;
            row.appendChild(stemPreview);

            const actions = doc.createElement("div");
            actions.className = "inkmate-picker-item-actions";

            const primaryBtn = doc.createElement("button");
            primaryBtn.className = "mod-cta";
            primaryBtn.textContent = this.insertFormat === "block" ? "插入题目卡片" : "插入 [[tiku:ID]]";
            primaryBtn.addEventListener("click", () => {
              const text =
                this.insertFormat === "block"
                  ? `${formatQuestionCodeBlock(question.id)}\n`
                  : formatInlineTikuReference(question.id);
              this.callbacks.onSelect(text, question);
              this.close();
            });
            actions.appendChild(primaryBtn);

            const altBtn = doc.createElement("button");
            altBtn.textContent = this.insertFormat === "block" ? "仅插 [[tiku:ID]]" : "插入卡片代码块";
            altBtn.addEventListener("click", () => {
              const text =
                this.insertFormat === "block"
                  ? formatInlineTikuReference(question.id)
                  : `${formatQuestionCodeBlock(question.id)}\n`;
              this.callbacks.onSelect(text, question);
              this.close();
            });
            actions.appendChild(altBtn);

            row.appendChild(actions);
            listEl.appendChild(row);
          }
        } catch (error) {
          statusEl.textContent = `检索失败：${error instanceof Error ? error.message : String(error)}`;
        }
      };

      searchInput.addEventListener("input", () => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void runSearch(searchInput.value);
        }, 250);
      });

      spaceSelect.addEventListener("change", () => {
        const val = Number(spaceSelect.value);
        this.selectedSpaceId = Number.isInteger(val) && val > 0 ? val : undefined;
        void runSearch(searchInput.value);
      });

      formatSelect.addEventListener("change", () => {
        this.insertFormat = formatSelect.value === "inline" ? "inline" : "block";
        void runSearch(searchInput.value);
      });

      // 加载空间下拉并执行首次检索
      void (async () => {
        try {
          const client = this.callbacks.getClient();
          const { items } = await client.listSpaces();
          this.spaces = items;
          for (const space of this.spaces) {
            const opt = doc.createElement("option");
            opt.value = String(space.id);
            opt.textContent = space.name;
            spaceSelect.appendChild(opt);
          }
        } catch {
          // 空间列表失败时仍允许按全局检索
        }
        await runSearch("");
      })();

      searchInput.focus?.();
    }

    override onClose(): void {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      this.contentEl.innerHTML = "";
    }
  };
}

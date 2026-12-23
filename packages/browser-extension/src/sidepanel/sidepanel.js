// 同砚剪题助手侧边栏主逻辑（无任何第三方依赖，严格遵守 MV3 CSP）。

import {
  InkmateOpenClient,
  QUESTION_TYPES,
  flattenCatalogTree,
  normalizeDifficulty,
  normalizeQuestionType,
} from "../shared/client.js";
import { dataUrlToBlob } from "../shared/crop.js";
import {
  STORAGE_KEYS,
  clearPendingClip,
  loadAiConfig,
  loadConnectionConfig,
  loadPendingClip,
  loadWorkspaceMemory,
  resolveActiveConnection,
  saveAiConfig,
  saveWorkspaceMemory,
} from "../shared/storage.js";

const ext = globalThis.browser ?? globalThis.chrome;

const state = {
  mode: "snip", // "snip" | "dom" | "vocab"
  viewMode: "edit", // "edit" | "preview"
  connConfig: null,
  activeConn: null,
  aiConfig: null,
  memory: null,
  spaces: [],
  catalogs: [],
  pinnedCatalogIds: [],
  snipImageDataUrl: "",
  snipWidth: 0,
  snipHeight: 0,
  pageUrl: "",
  pageTitle: "",
  difficulty: 3,
  options: [],
  multiDrafts: [],
  activeDraftIndex: 0,
  dedupTimer: null,
  dedupLastText: "",
  dedupItems: [],
};

const $ = (id) => document.getElementById(id);

function showToast(text, kind = "info", durationMs = 3800) {
  const el = $("toast");
  if (!el) return;
  el.textContent = text;
  el.className = `toast ${kind}`;
  el.classList.remove("hidden");
  clearTimeout(el._hideTimer);
  if (durationMs > 0) {
    el._hideTimer = setTimeout(() => el.classList.add("hidden"), durationMs);
  }
}

function sendBgMessage(payload) {
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = ext.runtime.sendMessage(payload, (response) => {
        const err = ext.runtime?.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

function applyTheme(theme) {
  const resolved = theme === "light" || theme === "dark" ? theme : "auto";
  document.documentElement.dataset.theme = resolved;
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 轻量本地 LaTeX 符号美化，用于纯离线实时预览（不加载任何外链 CDN 脚本）。
 */
function beautifyLatexForPreview(tex) {
  let s = escapeHtml(tex.trim());
  const replacements = [
    [/\\alpha\b/g, "α"],
    [/\\beta\b/g, "β"],
    [/\\gamma\b/g, "γ"],
    [/\\delta\b/g, "δ"],
    [/\\theta\b/g, "θ"],
    [/\\lambda\b/g, "λ"],
    [/\\mu\b/g, "μ"],
    [/\\pi\b/g, "π"],
    [/\\sigma\b/g, "σ"],
    [/\\omega\b/g, "ω"],
    [/\\Delta\b/g, "Δ"],
    [/\\Sigma\b/g, "Σ"],
    [/\\Omega\b/g, "Ω"],
    [/\\infty\b/g, "∞"],
    [/\\leq?\b/g, "≤"],
    [/\\geq?\b/g, "≥"],
    [/\\neq?\b/g, "≠"],
    [/\\approx\b/g, "≈"],
    [/\\pm\b/g, "±"],
    [/\\times\b/g, "×"],
    [/\\cdot\b/g, "·"],
    [/\\div\b/g, "÷"],
    [/\\to\b|\\rightarrow\b/g, "→"],
    [/\\Rightarrow\b/g, "⇒"],
    [/\\in\b/g, "∈"],
    [/\\subset\b/g, "⊂"],
    [/\\cup\b/g, "∪"],
    [/\\cap\b/g, "∩"],
    [/\\forall\b/g, "∀"],
    [/\\exists\b/g, "∃"],
    [/\\sum\b/g, "∑"],
    [/\\int\b/g, "∫"],
    [/\\sqrt\{([^{}]+)\}/g, "√($1)"],
    [/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, "($1)/($2)"],
    [/\^\{([^{}]+)\}/g, "<sup>$1</sup>"],
    [/_\{([^{}]+)\}/g, "<sub>$1</sub>"],
    [/\^([0-9a-zA-Z])/g, "<sup>$1</sup>"],
    [/_([0-9a-zA-Z])/g, "<sub>$1</sub>"],
  ];
  for (const [re, rep] of replacements) {
    s = s.replace(re, rep);
  }
  return s;
}

function renderRichMarkdownPreview(text) {
  if (!String(text || "").trim()) return "<span class=\"hint-line\">（空）</span>";
  const placeholders = [];
  const stash = (html) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `@@INK_PH_${idx}@@`;
  };

  let src = String(text);
  // 块级公式 $$...$$
  src = src.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) =>
    stash(`<div class="math-block">${beautifyLatexForPreview(tex)}</div>`),
  );
  // 行内公式 $...$
  src = src.replace(/\$([^$\n]+?)\$/g, (_, tex) =>
    stash(`<span class="math-inline">${beautifyLatexForPreview(tex)}</span>`),
  );
  // 图片 ![alt](url)（仅放行安全协议）
  src = src.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
    const cleanUrl = url.trim();
    if (/^(https?:|data:image\/|\/)/i.test(cleanUrl)) {
      const resolvedUrl =
        cleanUrl.startsWith("/") && state.activeConn?.baseUrl
          ? `${state.activeConn.baseUrl}${cleanUrl}`
          : cleanUrl;
      return stash(`<img src="${escapeHtml(resolvedUrl)}" alt="${escapeHtml(alt || "配图")}" />`);
    }
    return stash(`<code>${escapeHtml(alt || "图片")}</code>`);
  });

  let html = escapeHtml(src)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\n/g, "<br />");

  html = html.replace(/@@INK_PH_(\d+)@@/g, (_, idx) => placeholders[Number(idx)] || "");
  return html;
}

function buildOverleafLatexSnippet() {
  const type = $("fieldType").value;
  const stem = $("fieldStem").value.trim();
  const options = getOptionsFromDom();
  const answer = $("fieldAnswer").value.trim();
  const analysis = $("fieldAnalysis").value.trim();

  const lines = [];
  if (stem) lines.push(stem);
  if (options.length > 0 && (type === "single" || type === "multiple")) {
    lines.push("\\begin{enumerate}[label=\\Alph*.]");
    for (const opt of options) {
      lines.push(`  \\item ${opt}`);
    }
    lines.push("\\end{enumerate}");
  }
  if (answer) {
    lines.push(`\\textbf{答案：} ${answer}`);
  }
  if (analysis) {
    lines.push(`\\textbf{解析：} ${analysis}`);
  }
  return lines.join("\n\n");
}

function setMode(nextMode) {
  state.mode = nextMode;
  document.querySelectorAll(".mode-tab").forEach((btn) => {
    const active = btn.dataset.mode === nextMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });

  $("panelSnip").classList.toggle("hidden", nextMode !== "snip");
  $("panelDom").classList.toggle("hidden", nextMode !== "dom");
  $("panelVocab").classList.toggle("hidden", nextMode !== "vocab");

  const isQuestionMode = nextMode === "snip" || nextMode === "dom";
  $("questionFormSection").classList.toggle("hidden", !isQuestionMode);
  $("targetSection").classList.toggle("hidden", !isQuestionMode);
  $("questionFooter").classList.toggle("hidden", !isQuestionMode);
  if (!isQuestionMode) {
    $("dedupBanner").classList.add("hidden");
  }
}

function renderAiEngineStatus() {
  const engine = state.aiConfig?.engine === "byok" ? "byok" : "cloud";
  $("btnEngineCloud").classList.toggle("active", engine === "cloud");
  $("btnEngineByok").classList.toggle("active", engine === "byok");

  const notice = $("aiEngineNotice");
  if (engine === "byok") {
    const model = state.aiConfig?.byok?.model || "未配置模型";
    const hasKey = Boolean(state.aiConfig?.byok?.apiKey);
    notice.className = "engine-notice byok";
    notice.textContent = hasKey
      ? `隐私直连模式：使用本机自带 API Key 直连 ${model}，绝不经过同砚服务器（0 同砚点数）。`
      : "尚未填写第三方 API Key，请先点击右上角 ⚙ 打开设置页配置（仅存本机 storage.local）。";
  } else {
    notice.className = "engine-notice";
    notice.textContent = "使用同砚云端多模态识题接口（POST /api/open/v1/ai/ocr），识别后展示本次消耗点数。";
  }
}

function setSnipPreview(dataUrl, width = 0, height = 0) {
  state.snipImageDataUrl = dataUrl || "";
  state.snipWidth = width;
  state.snipHeight = height;

  const hasImage = Boolean(state.snipImageDataUrl);
  $("snipPreviewWrap").classList.toggle("hidden", !hasImage);
  $("attachSnipOption").classList.toggle("hidden", !hasImage);
  $("btnRunOcr").disabled = !hasImage;

  if (hasImage) {
    $("snipPreviewImg").src = state.snipImageDataUrl;
    $("snipDimensions").textContent = width && height ? `${width} × ${height} px` : "已加载截图";
  } else {
    $("snipPreviewImg").removeAttribute("src");
    $("snipDimensions").textContent = "";
    $("chkAttachSnip").checked = false;
    $("ocrResultBanner").classList.add("hidden");
    $("multiQuestionSwitcher").classList.add("hidden");
  }
}

function setDifficulty(level) {
  state.difficulty = normalizeDifficulty(level);
  document.querySelectorAll(".diff-pill").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.diff) === state.difficulty);
  });
}

function renderOptionsList(options) {
  state.options = Array.isArray(options) ? [...options] : [];
  const container = $("optionsList");
  container.innerHTML = "";
  const letters = "ABCDEFGH";
  state.options.forEach((optText, idx) => {
    const row = document.createElement("div");
    row.className = "option-row";

    const badge = document.createElement("span");
    badge.className = "option-letter";
    badge.textContent = letters[idx] || String(idx + 1);

    const input = document.createElement("input");
    input.type = "text";
    input.value = optText;
    input.placeholder = `选项 ${badge.textContent} 内容`;
    input.addEventListener("input", () => {
      state.options[idx] = input.value;
      if (state.viewMode === "preview") renderDraftPreview();
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "option-remove";
    removeBtn.title = "删除该选项";
    removeBtn.textContent = "×";
    removeBtn.addEventListener("click", () => {
      state.options.splice(idx, 1);
      renderOptionsList(state.options);
      if (state.viewMode === "preview") renderDraftPreview();
    });

    row.append(badge, input, removeBtn);
    container.appendChild(row);
  });
}

function getOptionsFromDom() {
  return state.options.map((s) => String(s || "").trim()).filter(Boolean);
}

function applyDraftToForm(draft) {
  if (!draft) return;
  const options = Array.isArray(draft.options) ? draft.options : [];
  $("fieldType").value = normalizeQuestionType(draft.type, options.length);
  $("fieldStem").value = draft.stem || "";
  renderOptionsList(options);
  $("fieldAnswer").value = draft.answer || "";
  $("fieldAnalysis").value = draft.analysis || "";
  setDifficulty(draft.difficulty ?? 3);
  $("fieldKnowledge").value = Array.isArray(draft.knowledge) ? draft.knowledge.join(", ") : "";
  if (state.pageTitle && !$("fieldSource").value.trim()) {
    $("fieldSource").value = state.pageTitle.slice(0, 80);
  }
  if (state.viewMode === "preview") renderDraftPreview();
  scheduleDedupCheck();
}

function renderDraftPreview() {
  const box = $("draftPreviewArea");
  const typeVal = $("fieldType").value;
  const typeLabel = QUESTION_TYPES.find((t) => t.value === typeVal)?.label || "解答题";
  const stem = $("fieldStem").value;
  const options = getOptionsFromDom();
  const answer = $("fieldAnswer").value;
  const analysis = $("fieldAnalysis").value;

  const letters = "ABCDEFGH";
  const optHtml =
    options.length > 0
      ? `<div>${options
          .map((o, i) => `<div><strong>${letters[i] || i + 1}.</strong> ${renderRichMarkdownPreview(o)}</div>`)
          .join("")}</div>`
      : "";

  box.innerHTML = `
    <div>
      <div class="preview-label">${escapeHtml(typeLabel)} · 难度 ${"★".repeat(state.difficulty)}</div>
      <div>${renderRichMarkdownPreview(stem)}</div>
    </div>
    ${optHtml}
    ${
      answer.trim()
        ? `<div><div class="preview-label">参考答案</div><div>${renderRichMarkdownPreview(answer)}</div></div>`
        : ""
    }
    ${
      analysis.trim()
        ? `<div><div class="preview-label">解析</div><div>${renderRichMarkdownPreview(analysis)}</div></div>`
        : ""
    }
  `;
}

function getOpenClient() {
  if (!state.activeConn?.configured) {
    throw new Error("未配置同砚连接，请先点击右上角 ⚙ 完成设置");
  }
  return new InkmateOpenClient({
    baseUrl: state.activeConn.baseUrl,
    token: state.activeConn.token,
  });
}

async function refreshConnectionAndSpaces() {
  state.connConfig = await loadConnectionConfig();
  state.activeConn = resolveActiveConnection(state.connConfig);
  state.aiConfig = await loadAiConfig();
  state.memory = await loadWorkspaceMemory();
  applyTheme(state.memory.theme);
  renderAiEngineStatus();

  const badge = $("connBadge");
  const badgeText = $("connBadgeText");

  if (!state.activeConn.configured) {
    badge.className = "conn-badge warn";
    badgeText.textContent = "未连接同砚（点击配置）";
    $("selectSpace").innerHTML = '<option value="">请先配置连接…</option>';
    $("selectCatalog").innerHTML = '<option value="">请先配置连接…</option>';
    return;
  }

  try {
    const client = getOpenClient();
    const [meRes, spacesRes] = await Promise.all([client.getMe(), client.listSpaces()]);
    const userName = meRes?.user?.display_name || "已连接";
    const modeTag = state.activeConn.mode === "desktop" ? "桌面直连" : state.activeConn.mode === "pkce" ? "OAuth" : "PAT";
    badge.className = "conn-badge ok";
    badgeText.textContent = `${userName} · ${modeTag}`;

    state.spaces = Array.isArray(spacesRes?.items) ? spacesRes.items : [];
    renderSpaceSelect();
  } catch (error) {
    badge.className = "conn-badge warn";
    badgeText.textContent = "连接异常（点击检查设置）";
    showToast(error.message || "无法连接同砚服务", "error", 5000);
  }
}

function renderSpaceSelect() {
  const select = $("selectSpace");
  select.innerHTML = "";
  const writable = state.spaces.filter((s) => !s.readonly);
  if (state.spaces.length === 0) {
    select.innerHTML = '<option value="">暂无可用空间</option>';
    return;
  }

  for (const space of state.spaces) {
    const opt = document.createElement("option");
    opt.value = String(space.id);
    opt.textContent = space.readonly ? `${space.name}（只读）` : space.name;
    opt.disabled = Boolean(space.readonly);
    select.appendChild(opt);
  }

  const preferredId = state.memory?.lastSpaceId;
  const validPreferred = writable.find((s) => s.id === preferredId);
  const chosen = validPreferred || writable[0] || state.spaces[0];
  if (chosen) {
    select.value = String(chosen.id);
    loadCatalogsForSpace(chosen.id);
  }
}

async function loadCatalogsForSpace(spaceId) {
  const select = $("selectCatalog");
  select.innerHTML = '<option value="">加载目录中…</option>';
  $("pinnedCatalogsWrap").classList.add("hidden");

  if (!spaceId || !state.activeConn?.configured) return;

  try {
    const client = getOpenClient();
    const res = await client.getCatalogTree({ space_id: Number(spaceId), module: "question" });
    state.pinnedCatalogIds = Array.isArray(res?.pinned_catalog_ids) ? res.pinned_catalog_ids : [];
    state.catalogs = flattenCatalogTree(res?.items || [], state.pinnedCatalogIds);
    renderCatalogSelect();
  } catch (error) {
    select.innerHTML = '<option value="">目录加载失败</option>';
    showToast(error.message || "加载目录失败", "error");
  }
}

function renderCatalogSelect() {
  const select = $("selectCatalog");
  select.innerHTML = "";
  if (state.catalogs.length === 0) {
    select.innerHTML = '<option value="">该空间暂无目录，请先新建</option>';
    $("pinnedCatalogsWrap").classList.add("hidden");
    return;
  }

  for (const cat of state.catalogs) {
    const opt = document.createElement("option");
    opt.value = String(cat.id);
    const indent = cat.depth > 0 ? `${"　".repeat(cat.depth)}└ ` : "";
    const pinPrefix = cat.pinned ? "★ " : "";
    opt.textContent = `${indent}${pinPrefix}${cat.name}`;
    select.appendChild(opt);
  }

  const rememberedId = state.memory?.lastCatalogId;
  const hasRemembered = state.catalogs.some((c) => c.id === rememberedId);
  const firstPinned = state.catalogs.find((c) => c.pinned);
  const selectedId = hasRemembered
    ? rememberedId
    : firstPinned
      ? firstPinned.id
      : state.catalogs[0].id;
  select.value = String(selectedId);

  renderPinnedCatalogChips();
}

function renderPinnedCatalogChips() {
  const pinnedItems = state.catalogs.filter((c) => c.pinned);
  const wrap = $("pinnedCatalogsWrap");
  const container = $("pinnedCatalogChips");
  container.innerHTML = "";
  if (pinnedItems.length === 0) {
    wrap.classList.add("hidden");
    return;
  }
  const currentId = Number($("selectCatalog").value);
  for (const cat of pinnedItems) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `pinned-chip${cat.id === currentId ? " active" : ""}`;
    chip.textContent = cat.name;
    chip.addEventListener("click", () => {
      $("selectCatalog").value = String(cat.id);
      persistSelectedTarget();
      renderPinnedCatalogChips();
    });
    container.appendChild(chip);
  }
  wrap.classList.remove("hidden");
}

function persistSelectedTarget() {
  const spaceId = Number($("selectSpace").value) || null;
  const catalogId = Number($("selectCatalog").value) || null;
  const catalog = state.catalogs.find((c) => c.id === catalogId);
  saveWorkspaceMemory({
    lastSpaceId: spaceId,
    lastCatalogId: catalogId,
    lastCatalogName: catalog?.name || "",
  }).catch(() => {});
}

// --- 相似题实时查重 ---

function scheduleDedupCheck() {
  if (!state.memory?.autoDedup) return;
  clearTimeout(state.dedupTimer);
  const stem = $("fieldStem").value.trim();
  if (stem.length < 12) {
    $("dedupBanner").classList.add("hidden");
    return;
  }
  state.dedupTimer = setTimeout(() => {
    runDedupCheck(false);
  }, 650);
}

async function runDedupCheck(manual = false) {
  const stem = $("fieldStem").value.trim();
  if (stem.length < 6) {
    if (manual) showToast("请先输入至少 6 个字符的题干再查重", "info");
    return;
  }
  if (!state.activeConn?.configured) {
    if (manual) showToast("未连接同砚，无法查重", "error");
    return;
  }
  if (!manual && stem === state.dedupLastText) return;
  state.dedupLastText = stem;

  try {
    const client = getOpenClient();
    const spaceId = Number($("selectSpace").value) || undefined;
    const res = await client.findSimilarQuestions({ text: stem, space_id: spaceId, limit: 5 });
    const items = Array.isArray(res?.items) ? res.items : [];
    state.dedupItems = items;

    if (items.length === 0) {
      $("dedupBanner").classList.add("hidden");
      if (manual) showToast("未发现相似题目，可安心入库", "success");
      return;
    }

    $("dedupTitle").textContent = `发现 ${items.length} 道相似题目，建议核对避免重复录题`;
    const list = $("dedupList");
    list.innerHTML = "";
    for (const q of items) {
      const card = document.createElement("div");
      card.className = "dedup-item";
      const meta = document.createElement("div");
      meta.className = "dedup-item-meta";
      const tLabel = QUESTION_TYPES.find((t) => t.value === q.type)?.label || q.type || "题目";
      meta.textContent = `#${q.id} · ${tLabel}${q.source ? ` · ${q.source}` : ""}`;
      const body = document.createElement("div");
      body.textContent = String(q.stem || "").slice(0, 120) + (String(q.stem || "").length > 120 ? "…" : "");
      card.append(meta, body);
      list.appendChild(card);
    }
    $("dedupBanner").classList.remove("hidden");
    if (manual) {
      list.classList.remove("hidden");
      $("btnToggleDedupList").textContent = "收起";
    }
  } catch (error) {
    if (manual) showToast(`查重失败：${error.message}`, "error");
  }
}

// --- 处理来自背景脚本 / 剪贴板的捕获数据 ---

function applyIncomingClip(clip) {
  if (!clip || typeof clip !== "object") return;
  state.pageUrl = clip.pageUrl || state.pageUrl;
  state.pageTitle = clip.pageTitle || state.pageTitle;

  if (clip.mode === "snip" && clip.imageDataUrl) {
    setMode("snip");
    setSnipPreview(clip.imageDataUrl, clip.width || 0, clip.height || 0);
    if (clip.pageTitle && !$("fieldSource").value.trim()) {
      $("fieldSource").value = clip.pageTitle.slice(0, 80);
    }
    showToast("区域截图已就绪，点击「开始 AI 识别题目」即可解析", "success");
    return;
  }

  if (clip.mode === "dom") {
    setMode("dom");
    const stats = $("domExtractStats");
    stats.textContent = `无损提取完成：共还原 ${clip.formulaCount || 0} 处 LaTeX 公式（消耗 0 点数）`;
    stats.classList.remove("hidden");
    if (clip.draft) {
      applyDraftToForm(clip.draft);
    } else if (clip.markdown) {
      $("fieldStem").value = clip.markdown;
      scheduleDedupCheck();
    }
    showToast("已无损提取网页题目与公式（0 点数）", "success");
    return;
  }

  if (clip.mode === "vocab") {
    setMode("vocab");
    $("vocabHeadword").value = clip.headword || "";
    $("vocabWord").value = clip.word || "";
    $("vocabContext").value = clip.context_sentence || "";
    $("vocabMeaning").focus();
    showToast(`已捕获生词「${clip.word || clip.headword}」，补充释义即可存入云端生词本`, "success");
  }
}

async function checkOverleafAvailability() {
  try {
    const res = await sendBgMessage({ type: "DETECT_OVERLEAF" });
    const label = $("overleafStatus");
    if (res?.available) {
      label.textContent = res.isOverleafHost
        ? `已检测到 Overleaf (${res.editor})`
        : `检测到可写编辑器 (${res.editor})`;
      label.classList.add("detected");
    } else {
      label.textContent = "Overleaf / LaTeX 导出";
      label.classList.remove("detected");
    }
  } catch {
    // 忽略内置页面检测异常
  }
}

// --- 事件绑定 ---

function bindEvents() {
  // 模式切换
  document.querySelectorAll(".mode-tab").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.dataset.mode));
  });

  // 打开设置
  const openOptions = () => {
    if (ext?.runtime?.openOptionsPage) ext.runtime.openOptionsPage();
    else window.open("../options/index.html", "_blank");
  };
  $("btnSettings").addEventListener("click", openOptions);
  $("connBadge").addEventListener("click", openOptions);

  // 刷新空间与目录
  $("btnRefreshSpaces").addEventListener("click", () => {
    refreshConnectionAndSpaces().then(() => showToast("已刷新空间与目录", "info", 1800));
  });

  // 切换明暗纸面主题
  $("btnTheme").addEventListener("click", async () => {
    const order = ["auto", "light", "dark"];
    const cur = state.memory?.theme || "auto";
    const next = order[(order.indexOf(cur) + 1) % order.length];
    state.memory = await saveWorkspaceMemory({ theme: next });
    applyTheme(next);
    const labelMap = { auto: "跟随系统", light: "浅色宣纸", dark: "深色墨韵" };
    showToast(`主题已切换：${labelMap[next]}`, "info", 1600);
  });

  // 框选区域截图
  $("btnStartSnip").addEventListener("click", async () => {
    try {
      const res = await sendBgMessage({ type: "START_SNIP_FROM_PANEL" });
      if (!res?.ok) {
        if (!res?.cancelled) showToast(res?.error || res?.reason || "截图未完成", "error");
        return;
      }
      applyIncomingClip(res.clip);
      await clearPendingClip();
    } catch (error) {
      showToast(error.message || "无法启动框选截图", "error");
    }
  });

  // 本地选图
  $("inputFileImage").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setSnipPreview(reader.result);
        showToast(`已载入本地图片：${file.name}`, "success");
      }
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  });

  // 剪贴板粘贴图片
  document.addEventListener("paste", (event) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string") {
            setMode("snip");
            setSnipPreview(reader.result);
            showToast("已从剪贴板粘贴题目截图", "success");
          }
        };
        reader.readAsDataURL(file);
        event.preventDefault();
        break;
      }
    }
  });

  $("btnClearSnip").addEventListener("click", () => setSnipPreview(""));

  // 仅上传截图作为配图插入题干
  $("btnInsertFigureNow").addEventListener("click", async () => {
    if (!state.snipImageDataUrl) return;
    const btn = $("btnInsertFigureNow");
    btn.disabled = true;
    try {
      const client = getOpenClient();
      const blob = dataUrlToBlob(state.snipImageDataUrl);
      const uploaded = await client.uploadImage({
        file: blob,
        filename: "clip-figure.png",
        space_id: Number($("selectSpace").value) || undefined,
        catalog_id: Number($("selectCatalog").value) || undefined,
      });
      const md = uploaded?.image?.markdown || `![](${uploaded?.image?.url || ""})`;
      const stemEl = $("fieldStem");
      stemEl.value = stemEl.value.trim() ? `${stemEl.value.trim()}\n\n${md}` : md;
      if (state.viewMode === "preview") renderDraftPreview();
      showToast("配图已上传并插入题干末尾", "success");
    } catch (error) {
      showToast(`配图上传失败：${error.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });

  // 切换双模式 AI 引擎
  const switchEngine = async (engine) => {
    state.aiConfig = await saveAiConfig({ engine });
    renderAiEngineStatus();
  };
  $("btnEngineCloud").addEventListener("click", () => switchEngine("cloud"));
  $("btnEngineByok").addEventListener("click", () => switchEngine("byok"));

  // 执行 AI 识图
  $("btnRunOcr").addEventListener("click", async () => {
    if (!state.snipImageDataUrl) return;
    const btn = $("btnRunOcr");
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = state.aiConfig?.engine === "byok" ? "直连第三方视觉模型识别中…" : "同砚云端识题中…";
    $("ocrResultBanner").classList.add("hidden");
    $("multiQuestionSwitcher").classList.add("hidden");

    try {
      const res = await sendBgMessage({
        type: "RUN_OCR",
        imageDataUrl: state.snipImageDataUrl,
        engineOverride: state.aiConfig?.engine || "cloud",
        spaceId: Number($("selectSpace").value) || undefined,
        catalogId: Number($("selectCatalog").value) || undefined,
      });

      if (!res?.ok) {
        throw new Error(res?.error || "识图失败");
      }

      state.multiDrafts = Array.isArray(res.drafts) && res.drafts.length > 0 ? res.drafts : [res.draft];
      state.activeDraftIndex = 0;
      applyDraftToForm(state.multiDrafts[0]);

      const banner = $("ocrResultBanner");
      if (res.engine === "byok") {
        banner.textContent = `第三方直连（${res.model}）识别完成 · 消耗 0 同砚点数`;
      } else {
        banner.textContent = `同砚云端识图完成 · 本次消耗 ${res.creditsSpent ?? 0} 点`;
      }
      banner.classList.remove("hidden");

      if (state.multiDrafts.length > 1) {
        const bar = $("multiQuestionSwitcher");
        bar.innerHTML = "";
        state.multiDrafts.forEach((d, idx) => {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = `multi-q-chip${idx === 0 ? " active" : ""}`;
          chip.textContent = `第 ${idx + 1} 题`;
          chip.addEventListener("click", () => {
            state.activeDraftIndex = idx;
            applyDraftToForm(d);
            bar.querySelectorAll(".multi-q-chip").forEach((c, i) => c.classList.toggle("active", i === idx));
          });
          bar.appendChild(chip);
        });
        bar.classList.remove("hidden");
      }

      showToast("题目识别完成，请核对后点击保存", "success");
    } catch (error) {
      showToast(error.message || "AI 识图失败", "error", 5500);
    } finally {
      btn.disabled = !state.snipImageDataUrl;
      btn.textContent = origText;
    }
  });

  // DOM 无损提取
  $("btnExtractDom").addEventListener("click", async () => {
    try {
      const res = await sendBgMessage({ type: "EXTRACT_SELECTION_FROM_PANEL" });
      if (!res?.ok) {
        showToast(res?.error || res?.reason || "未读取到选中内容", "error");
        return;
      }
      applyIncomingClip(res.clip);
      await clearPendingClip();
    } catch (error) {
      showToast(error.message || "网页内容提取失败", "error");
    }
  });

  // 编辑 / 实时预览切换
  const setView = (view) => {
    state.viewMode = view;
    $("btnViewEdit").classList.toggle("active", view === "edit");
    $("btnViewPreview").classList.toggle("active", view === "preview");
    $("draftEditArea").classList.toggle("hidden", view !== "edit");
    $("draftPreviewArea").classList.toggle("hidden", view !== "preview");
    if (view === "preview") renderDraftPreview();
  };
  $("btnViewEdit").addEventListener("click", () => setView("edit"));
  $("btnViewPreview").addEventListener("click", () => setView("preview"));

  // 难度选择
  document.querySelectorAll(".diff-pill").forEach((btn) => {
    btn.addEventListener("click", () => setDifficulty(Number(btn.dataset.diff)));
  });

  // 添加选项
  $("btnAddOption").addEventListener("click", () => {
    if (state.options.length >= 8) {
      showToast("最多支持 8 个选项（A–H）", "info");
      return;
    }
    state.options.push("");
    renderOptionsList(state.options);
  });

  // 题干输入触发防抖相似题查重
  $("fieldStem").addEventListener("input", scheduleDedupCheck);
  $("btnManualDedup").addEventListener("click", () => runDedupCheck(true));
  $("btnToggleDedupList").addEventListener("click", () => {
    const list = $("dedupList");
    const isHidden = list.classList.toggle("hidden");
    $("btnToggleDedupList").textContent = isHidden ? "展开" : "收起";
  });
  $("btnDismissDedup").addEventListener("click", () => $("dedupBanner").classList.add("hidden"));

  // Overleaf 复制 & 一键插入
  $("btnCopyLatex").addEventListener("click", async () => {
    const latex = buildOverleafLatexSnippet();
    if (!latex) {
      showToast("当前草稿为空，无可复制的 LaTeX", "info");
      return;
    }
    await navigator.clipboard.writeText(latex);
    showToast("已复制 LaTeX 片段到剪贴板", "success");
  });

  $("btnInsertOverleaf").addEventListener("click", async () => {
    const latex = buildOverleafLatexSnippet();
    if (!latex) {
      showToast("请先输入或识别题目内容", "info");
      return;
    }
    try {
      const res = await sendBgMessage({ type: "INSERT_INTO_OVERLEAF", latex });
      if (!res?.ok) {
        throw new Error(res?.error || res?.reason || "未检测到 Overleaf 编辑器");
      }
      showToast(`已插入到当前编辑器（${res.editor}）`, "success");
    } catch (error) {
      showToast(error.message || "插入 Overleaf 失败", "error");
    }
  });

  // 空间 / 目录切换与新建目录
  $("selectSpace").addEventListener("change", () => {
    const spaceId = Number($("selectSpace").value);
    persistSelectedTarget();
    loadCatalogsForSpace(spaceId);
  });

  $("selectCatalog").addEventListener("change", () => {
    persistSelectedTarget();
    renderPinnedCatalogChips();
  });

  $("btnNewCatalog").addEventListener("click", () => {
    $("newCatalogRow").classList.remove("hidden");
    $("inputNewCatalogName").focus();
  });
  $("btnCancelNewCatalog").addEventListener("click", () => {
    $("newCatalogRow").classList.add("hidden");
    $("inputNewCatalogName").value = "";
  });
  $("btnConfirmNewCatalog").addEventListener("click", async () => {
    const name = $("inputNewCatalogName").value.trim();
    const spaceId = Number($("selectSpace").value);
    if (!spaceId) {
      showToast("请先选择一个可写空间", "error");
      return;
    }
    if (!name) {
      showToast("请输入目录名称", "error");
      return;
    }
    try {
      const client = getOpenClient();
      const created = await client.createCatalog({ space_id: spaceId, name, module: "question" });
      $("newCatalogRow").classList.add("hidden");
      $("inputNewCatalogName").value = "";
      await loadCatalogsForSpace(spaceId);
      if (created?.catalog?.id) {
        $("selectCatalog").value = String(created.catalog.id);
        persistSelectedTarget();
      }
      showToast(`已创建目录「${name}」`, "success");
    } catch (error) {
      showToast(`创建目录失败：${error.message}`, "error");
    }
  });

  // 清空草稿
  $("btnResetDraft").addEventListener("click", () => {
    $("fieldType").value = "answer";
    $("fieldStem").value = "";
    renderOptionsList([]);
    $("fieldAnswer").value = "";
    $("fieldAnalysis").value = "";
    $("fieldKnowledge").value = "";
    $("fieldSource").value = "";
    setDifficulty(3);
    $("dedupBanner").classList.add("hidden");
    $("domExtractStats").classList.add("hidden");
    setSnipPreview("");
    if (state.viewMode === "preview") renderDraftPreview();
    showToast("草稿已清空", "info", 1500);
  });

  // 一键保存到同砚题库
  $("btnSaveQuestion").addEventListener("click", async () => {
    const btn = $("btnSaveQuestion");
    const catalogId = Number($("selectCatalog").value);
    const spaceId = Number($("selectSpace").value);
    let stem = $("fieldStem").value.trim();

    if (!stem) {
      showToast("题干不能为空，请先识别截图、提取网页或手动输入", "error");
      return;
    }
    if (!catalogId) {
      showToast("请选择目标目录（如暂无目录可点击「+ 新建目录」）", "error");
      return;
    }

    btn.disabled = true;
    const origLabel = btn.textContent;
    btn.textContent = "正在保存到同砚…";

    try {
      const client = getOpenClient();

      // 若勾选附带当前截图，先上传图片并将 Markdown 插到题干末尾
      if ($("chkAttachSnip").checked && state.snipImageDataUrl) {
        const blob = dataUrlToBlob(state.snipImageDataUrl);
        const uploaded = await client.uploadImage({
          file: blob,
          filename: "clip-question.png",
          space_id: spaceId || undefined,
          catalog_id: catalogId,
        });
        const imgMd = uploaded?.image?.markdown || `![](${uploaded?.image?.url || ""})`;
        if (imgMd && !stem.includes(imgMd)) {
          stem = `${stem}\n\n${imgMd}`;
          $("fieldStem").value = stem;
        }
      }

      const knowledge = $("fieldKnowledge")
        .value.split(/[,，、;；]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const options = getOptionsFromDom();

      const payload = {
        catalog_id: catalogId,
        type: normalizeQuestionType($("fieldType").value, options.length),
        difficulty: state.difficulty,
        stem,
        options,
        answer: $("fieldAnswer").value.trim(),
        analysis: $("fieldAnalysis").value.trim(),
        knowledge,
        source: $("fieldSource").value.trim() || state.pageTitle.slice(0, 80),
      };

      const res = await client.createQuestion(payload);
      persistSelectedTarget();
      showToast(`已成功保存到同砚题库（题目 #${res?.question?.id ?? ""}）`, "success", 4500);
    } catch (error) {
      showToast(`保存失败：${error.message}`, "error", 5500);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  });

  // 划词收生词
  $("btnCaptureWord").addEventListener("click", async () => {
    try {
      const res = await sendBgMessage({ type: "CAPTURE_WORD_FROM_PANEL" });
      if (!res?.ok) {
        showToast(res?.error || res?.reason || "未检测到选中的单词", "error");
        return;
      }
      applyIncomingClip(res.clip);
      await clearPendingClip();
    } catch (error) {
      showToast(error.message || "捕获单词失败", "error");
    }
  });

  $("btnSaveVocab").addEventListener("click", async () => {
    const headword = $("vocabHeadword").value.trim().toLowerCase();
    const meaningZh = $("vocabMeaning").value.trim();
    if (!headword) {
      showToast("请填写词头（headword）", "error");
      return;
    }
    if (!meaningZh) {
      showToast("请填写中文释义", "error");
      return;
    }
    const btn = $("btnSaveVocab");
    btn.disabled = true;
    try {
      const client = getOpenClient();
      const splitList = (val) =>
        String(val || "")
          .split(/[,，、;；]/)
          .map((s) => s.trim())
          .filter(Boolean);
      const res = await client.upsertVocab({
        headword,
        word: $("vocabWord").value.trim() || headword,
        pos: $("vocabPos").value.trim(),
        phonetic_uk: $("vocabUk").value.trim(),
        phonetic_us: $("vocabUs").value.trim(),
        meaning_zh: meaningZh,
        context_sentence: $("vocabContext").value.trim(),
        collocations: splitList($("vocabCollocations").value),
        level_tags: splitList($("vocabTags").value),
        ai_note: $("vocabNote").value.trim(),
      });
      showToast(`生词「${res?.item?.headword || headword}」已存入同砚云端生词本`, "success");
    } catch (error) {
      showToast(`保存生词失败：${error.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  });

  // 监听来自 background 的实时推送（右键菜单 / 快捷键完成后）
  if (ext?.runtime?.onMessage) {
    ext.runtime.onMessage.addListener((message) => {
      if (message?.type === "INKMATE_CLIP_READY" && message.clip) {
        applyIncomingClip(message.clip);
        clearPendingClip().catch(() => {});
      }
    });
  }

  // 监听设置页修改 storage 后按需刷新（避免每次切目录或清空待处理剪辑时重复拉取空间树）
  if (ext?.storage?.onChanged) {
    ext.storage.onChanged.addListener((changes) => {
      const keys = Object.keys(changes || {});
      if (keys.includes(STORAGE_KEYS.CONNECTION_PREFS) || keys.includes(STORAGE_KEYS.CONNECTION_SECRETS)) {
        refreshConnectionAndSpaces().catch(() => {});
        return;
      }
      if (keys.includes(STORAGE_KEYS.AI_PREFS) || keys.includes(STORAGE_KEYS.BYOK_API_KEY)) {
        loadAiConfig()
          .then((cfg) => {
            state.aiConfig = cfg;
            renderAiEngineStatus();
          })
          .catch(() => {});
      }
      if (keys.includes(STORAGE_KEYS.WORKSPACE_MEMORY)) {
        loadWorkspaceMemory()
          .then((mem) => {
            state.memory = mem;
            applyTheme(mem.theme);
          })
          .catch(() => {});
      }
    });
  }
}

async function init() {
  bindEvents();
  await refreshConnectionAndSpaces();
  checkOverleafAvailability();

  const pending = await loadPendingClip();
  if (pending && Date.now() - Number(pending.capturedAt || 0) < 10 * 60 * 1000) {
    applyIncomingClip(pending);
    await clearPendingClip();
  }
}

init().catch((err) => showToast(err?.message || "初始化失败", "error"));

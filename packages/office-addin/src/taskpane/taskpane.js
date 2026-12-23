// 同砚 Word / WPS 题库加载项共享侧边栏逻辑（零外部依赖 ESM）。

import {
  DEFAULT_OFFICE_ADDIN_SCOPES,
  InkmateOfficeClient,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  generatePkcePair,
  normalizeBaseUrl,
  parseAuthorizationCallback,
  parseDesktopBridgeJson,
} from "../shared/client.js";
import { parseQuestionFromSelection } from "../shared/reverse-parser.js";
import {
  detectHost,
  getSelectedContent,
  insertQuestionOoxml,
  triggerDocxDownload,
  waitForHostReady,
} from "../adapters/host-bridge.js";

const STORAGE_CONN_KEY = "inkmate_office_addin_connection_v1";
const STORAGE_THEME_KEY = "inkmate_office_addin_theme_v1";
const STORAGE_PKCE_KEY = "inkmate_office_addin_pkce_pending_v1";

const TYPE_LABELS = {
  single: "单选题",
  multiple: "多选题",
  judge: "判断题",
  blank: "填空题",
  proof: "证明题",
  calc: "计算题",
  answer: "解答题",
};

const state = {
  host: detectHost(),
  client: new InkmateOfficeClient(),
  connection: {
    mode: "pat",
    baseUrl: "https://inkmate.work",
    token: "",
    clientId: "",
    userName: "",
  },
  activeTab: "search",
  spaces: [],
  selectedSpaceId: null,
  catalogTree: [],
  pinnedCatalogIds: new Set(),
  selectedCatalogId: null,
  selectedCatalogName: "",
  questions: [],
  page: 1,
  totalPages: 1,
  total: 0,
  basket: new Map(), // id -> question summary
  reverseSpaceId: null,
  reverseCatalogs: [],
  reversePinnedIds: new Set(),
  reverseOptions: [],
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(message, kind = "info", durationMs = 4500) {
  const bar = $("toast-bar");
  bar.textContent = message;
  bar.className = `toast-bar ${kind === "ok" ? "is-ok" : kind === "warn" ? "is-warn" : kind === "error" ? "is-error" : ""}`;
  bar.hidden = false;
  clearTimeout(showToast._timer);
  if (durationMs > 0) {
    showToast._timer = setTimeout(() => {
      bar.hidden = true;
    }, durationMs);
  }
}

function renderStars(difficulty) {
  const d = Math.max(1, Math.min(5, Number(difficulty) || 3));
  return "★".repeat(d) + "☆".repeat(5 - d);
}

function flattenCatalogs(nodes, depth = 0, out = []) {
  for (const node of nodes || []) {
    out.push({ node, depth });
    if (Array.isArray(node.children) && node.children.length > 0) {
      flattenCatalogs(node.children, depth + 1, out);
    }
  }
  return out;
}

function loadSavedConnection() {
  try {
    const raw = localStorage.getItem(STORAGE_CONN_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (saved && typeof saved === "object") {
      state.connection = { ...state.connection, ...saved };
      if (state.connection.baseUrl && state.connection.token) {
        state.client.setConfig({
          baseUrl: state.connection.baseUrl,
          token: state.connection.token,
        });
      }
    }
  } catch {
    // ignore corrupted storage
  }
}

function persistConnection() {
  try {
    localStorage.setItem(STORAGE_CONN_KEY, JSON.stringify(state.connection));
  } catch {
    // ignore storage quota errors
  }
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") {
    root.setAttribute("data-theme", theme);
  } else {
    root.removeAttribute("data-theme");
  }
  try {
    localStorage.setItem(STORAGE_THEME_KEY, theme || "auto");
  } catch {
    // ignore
  }
  const btn = $("btn-theme");
  if (btn) {
    btn.textContent = theme === "dark" ? "☾" : theme === "light" ? "☀" : "◐";
    btn.title = `当前主题：${theme === "dark" ? "深色暖炭" : theme === "light" ? "浅色宣纸" : "跟随系统"}（点击切换）`;
  }
}

function initTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(STORAGE_THEME_KEY) || "auto";
  } catch {
    saved = "auto";
  }
  applyTheme(saved);
  $("btn-theme").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "auto";
    const next = cur === "auto" ? "light" : cur === "light" ? "dark" : "auto";
    applyTheme(next);
  });
}

function switchTab(tabName) {
  const valid = ["search", "reverse", "connect"].includes(tabName) ? tabName : "search";
  state.activeTab = valid;
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const active = btn.dataset.tab === valid;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    const active = panel.dataset.panel === valid;
    panel.hidden = !active;
    panel.classList.toggle("is-active", active);
  });
  $("basket-dock").hidden = valid !== "search";
}

function updateHostBadge() {
  const badge = $("host-badge");
  badge.textContent = `${state.host.label} · ${state.host.capabilities.nativeOoxml ? "原生公式" : "兼容导出"}`;
  badge.title = state.host.detail;
}

function updateConnectionUi() {
  const connected = state.client.isConfigured();
  const pill = $("conn-pill");
  const detail = $("conn-detail");
  const disconnectBtn = $("btn-disconnect");

  if (connected) {
    pill.textContent = state.connection.userName ? `已连·${state.connection.userName}` : "已连接";
    pill.classList.add("is-online");
    pill.classList.remove("is-offline");
    detail.textContent = `已连接 ${state.connection.baseUrl}（${
      state.connection.mode === "desktop" ? "桌面桥接" : state.connection.mode === "pkce" ? "OAuth2 PKCE" : "个人令牌"
    }）`;
    disconnectBtn.hidden = false;
  } else {
    pill.textContent = "未连接";
    pill.classList.remove("is-online");
    pill.classList.add("is-offline");
    detail.textContent = "尚未连接";
    disconnectBtn.hidden = true;
  }

  $("search-unconnected-notice").hidden = connected;
  $("search-workspace").hidden = !connected;

  // 同步连接表单初始值
  $("pat-base-url").value = state.connection.baseUrl || "https://inkmate.work";
  $("pkce-base-url").value = state.connection.baseUrl || "https://inkmate.work";
  if (state.connection.clientId) $("pkce-client-id").value = state.connection.clientId;
  if (state.connection.mode === "desktop" && state.connection.baseUrl) {
    $("desktop-base-url").value = state.connection.baseUrl;
  }
  if (!$("pkce-redirect-uri").value) {
    const cleanUrl = `${window.location.origin}${window.location.pathname}`;
    $("pkce-redirect-uri").value = cleanUrl;
  }
}

async function verifyAndBootstrapConnection(mode, baseUrl, token, extra = {}) {
  const normalized = normalizeBaseUrl(baseUrl);
  const cleanToken = String(token || "").trim();
  if (!cleanToken) throw new Error("请输入有效的访问令牌");

  state.client.setConfig({ baseUrl: normalized, token: cleanToken });
  let userName = "";
  try {
    const me = await state.client.getMe();
    userName = me?.user?.display_name || "";
  } catch (err) {
    // 若令牌未勾选 profile:read，则以 listSpaces 验证连通性
    if (err?.code === "insufficient_scope") {
      await state.client.listSpaces();
    } else {
      throw err;
    }
  }

  state.connection = {
    ...state.connection,
    ...extra,
    mode,
    baseUrl: normalized,
    token: cleanToken,
    userName,
  };
  persistConnection();
  updateConnectionUi();
  await loadSpacesAndInitialData();
  showToast(userName ? `已连接同砚账号：${userName}` : "已成功连接同砚题库", "ok");
  switchTab("search");
}

async function loadSpacesAndInitialData() {
  if (!state.client.isConfigured()) return;
  try {
    const res = await state.client.listSpaces();
    state.spaces = Array.isArray(res.items) ? res.items : [];
    renderSpaceSelectors();
    if (state.spaces.length > 0) {
      if (!state.selectedSpaceId || !state.spaces.some((s) => s.id === state.selectedSpaceId)) {
        state.selectedSpaceId = state.spaces[0].id;
      }
      $("search-space").value = String(state.selectedSpaceId);
      await loadCatalogsForSearch(state.selectedSpaceId);
      await runQuestionSearch(1);

      const writable = state.spaces.filter((s) => !s.readonly);
      if (writable.length > 0) {
        state.reverseSpaceId = writable[0].id;
        $("reverse-space").value = String(state.reverseSpaceId);
        await loadCatalogsForReverse(state.reverseSpaceId);
      }
    }
  } catch (err) {
    showToast(`加载空间失败：${err.message}`, "error", 6000);
  }
}

function renderSpaceSelectors() {
  const searchSel = $("search-space");
  const reverseSel = $("reverse-space");
  searchSel.innerHTML = "";
  reverseSel.innerHTML = "";

  for (const sp of state.spaces) {
    const opt = document.createElement("option");
    opt.value = String(sp.id);
    opt.textContent = sp.is_public ? `${sp.name}（公开只读）` : sp.name;
    searchSel.appendChild(opt);
  }

  const writable = state.spaces.filter((sp) => !sp.readonly);
  if (writable.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无可写入的私有空间";
    reverseSel.appendChild(opt);
  } else {
    for (const sp of writable) {
      const opt = document.createElement("option");
      opt.value = String(sp.id);
      opt.textContent = sp.name;
      reverseSel.appendChild(opt);
    }
  }
}

async function loadCatalogsForSearch(spaceId) {
  state.selectedCatalogId = null;
  state.selectedCatalogName = "";
  updateSelectedCatalogChip();
  try {
    const res = await state.client.getCatalogTree({ space_id: spaceId, module: "question" });
    state.catalogTree = Array.isArray(res.items) ? res.items : [];
    state.pinnedCatalogIds = new Set(Array.isArray(res.pinned_catalog_ids) ? res.pinned_catalog_ids : []);
    renderCatalogTree();
  } catch (err) {
    state.catalogTree = [];
    state.pinnedCatalogIds = new Set();
    renderCatalogTree();
    showToast(`目录树加载失败：${err.message}`, "warn");
  }
}

async function loadCatalogsForReverse(spaceId) {
  const sel = $("reverse-catalog");
  sel.innerHTML = "";
  if (!spaceId) return;
  try {
    const res = await state.client.getCatalogTree({ space_id: spaceId, module: "question" });
    const flat = flattenCatalogs(res.items || []);
    const pinnedSet = new Set(res.pinned_catalog_ids || []);
    state.reverseCatalogs = flat;
    state.reversePinnedIds = pinnedSet;

    if (flat.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "该空间下暂无目录";
      sel.appendChild(opt);
      return;
    }

    // 将常用固定目录置顶方便快速录题
    const pinnedFirst = flat.filter((f) => pinnedSet.has(f.node.id));
    if (pinnedFirst.length > 0) {
      const group = document.createElement("optgroup");
      group.label = "★ 常用目录";
      for (const item of pinnedFirst) {
        const opt = document.createElement("option");
        opt.value = String(item.node.id);
        opt.textContent = `★ ${item.node.name}`;
        group.appendChild(opt);
      }
      sel.appendChild(group);
    }

    const allGroup = document.createElement("optgroup");
    allGroup.label = "全部目录";
    for (const item of flat) {
      const opt = document.createElement("option");
      opt.value = String(item.node.id);
      opt.textContent = `${"　".repeat(item.depth)}${pinnedSet.has(item.node.id) ? "★ " : ""}${item.node.name}`;
      allGroup.appendChild(opt);
    }
    sel.appendChild(allGroup);
  } catch (err) {
    showToast(`目标目录加载失败：${err.message}`, "warn");
  }
}

function updateSelectedCatalogChip() {
  const label = $("selected-catalog-name");
  const clearBtn = $("btn-clear-catalog");
  if (state.selectedCatalogId) {
    label.textContent = `当前目录：${state.selectedCatalogName}`;
    clearBtn.hidden = false;
  } else {
    label.textContent = "当前：全部目录";
    clearBtn.hidden = true;
  }
}

function renderCatalogTree() {
  const pinnedBar = $("pinned-catalogs-bar");
  const treeEl = $("catalog-tree");
  const flat = flattenCatalogs(state.catalogTree);

  pinnedBar.innerHTML = "";
  const pinnedNodes = flat.filter((item) => state.pinnedCatalogIds.has(item.node.id));
  if (pinnedNodes.length > 0) {
    pinnedBar.hidden = false;
    for (const { node } of pinnedNodes) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `pinned-chip ${state.selectedCatalogId === node.id ? "is-selected" : ""}`;
      chip.textContent = `★ ${node.name}`;
      chip.addEventListener("click", () => {
        if (state.selectedCatalogId === node.id) {
          state.selectedCatalogId = null;
          state.selectedCatalogName = "";
        } else {
          state.selectedCatalogId = node.id;
          state.selectedCatalogName = node.name;
        }
        updateSelectedCatalogChip();
        renderCatalogTree();
        runQuestionSearch(1);
      });
      pinnedBar.appendChild(chip);
    }
  } else {
    pinnedBar.hidden = true;
  }

  treeEl.innerHTML = "";
  if (flat.length === 0) {
    treeEl.innerHTML = `<div class="muted-text" style="padding:6px">暂无目录</div>`;
    return;
  }

  for (const { node, depth } of flat) {
    const isPinned = state.pinnedCatalogIds.has(node.id);
    const row = document.createElement("div");
    row.className = `tree-node ${isPinned ? "is-pinned" : ""} ${state.selectedCatalogId === node.id ? "is-selected" : ""}`;
    row.style.paddingLeft = `${6 + depth * 14}px`;
    row.innerHTML = `
      <span>${isPinned ? '<span class="tree-pin">★</span> ' : ""}${escapeHtml(node.name)}</span>
      <span class="tree-count">${Number(node.question_count || 0)}</span>
    `;
    row.addEventListener("click", () => {
      state.selectedCatalogId = node.id;
      state.selectedCatalogName = node.name;
      updateSelectedCatalogChip();
      renderCatalogTree();
      runQuestionSearch(1);
    });
    treeEl.appendChild(row);
  }
}

async function runQuestionSearch(page = 1) {
  if (!state.client.isConfigured()) return;
  const listEl = $("question-list");
  listEl.innerHTML = `<div class="empty-card"><p class="empty-desc">正在搜索题目…</p></div>`;

  try {
    const res = await state.client.listQuestions({
      space_id: state.selectedSpaceId || undefined,
      catalog_id: state.selectedCatalogId || undefined,
      keyword: $("search-keyword").value.trim() || undefined,
      type: $("search-type").value || undefined,
      difficulty: $("search-difficulty").value ? Number($("search-difficulty").value) : undefined,
      page,
      pageSize: 15,
    });
    state.questions = Array.isArray(res.items) ? res.items : [];
    state.page = Number(res.page || page);
    state.total = Number(res.total || state.questions.length);
    state.totalPages = Math.max(1, Number(res.total_pages || 1));
    renderQuestionList();
  } catch (err) {
    listEl.innerHTML = `<div class="empty-card"><p class="empty-desc">搜索失败：${escapeHtml(err.message)}</p></div>`;
  }
}

function renderQuestionList() {
  const listEl = $("question-list");
  const summary = $("results-summary");
  const selectPageBtn = $("btn-select-page");
  const pager = $("pagination-bar");

  summary.textContent = `共 ${state.total} 道题`;
  selectPageBtn.hidden = state.questions.length === 0;
  pager.hidden = state.totalPages <= 1;
  $("page-indicator").textContent = `第 ${state.page} / ${state.totalPages} 页`;
  $("btn-prev-page").disabled = state.page <= 1;
  $("btn-next-page").disabled = state.page >= state.totalPages;

  if (state.questions.length === 0) {
    listEl.innerHTML = `<div class="empty-card"><p class="empty-title">未找到匹配的题目</p><p class="empty-desc">试试切换目录、减少关键词或调整题型/难度筛选。</p></div>`;
    return;
  }

  listEl.innerHTML = "";
  for (const q of state.questions) {
    const picked = state.basket.has(q.id);
    const card = document.createElement("article");
    card.className = `q-card ${picked ? "is-picked" : ""}`;
    const typeName = q.type_label || TYPE_LABELS[q.type] || q.type || "题目";
    const stemPreview = q.stem.length > 220 ? `${q.stem.slice(0, 220)}…` : q.stem;
    const opts = Array.isArray(q.options) && q.options.length > 0 ? q.options.slice(0, 4) : [];

    card.innerHTML = `
      <div class="q-head">
        <label class="q-head-left" style="cursor:pointer">
          <input type="checkbox" class="q-check" ${picked ? "checked" : ""} />
          <span class="q-badge">${escapeHtml(typeName)}</span>
          <span class="q-diff" title="难度 ${Number(q.difficulty || 3)}">${renderStars(q.difficulty)}</span>
          <span class="q-id">#${q.id}</span>
        </label>
        <button type="button" class="btn btn-ghost btn-sm q-quick-insert">直插</button>
      </div>
      <div class="q-stem">${escapeHtml(stemPreview)}</div>
      ${
        opts.length > 0
          ? `<div class="q-options-preview">${opts
              .map((opt, idx) => `<div>${String.fromCharCode(65 + idx)}. ${escapeHtml(opt)}</div>`)
              .join("")}</div>`
          : ""
      }
      <div class="q-foot">
        <span>${escapeHtml(q.source || (Array.isArray(q.knowledge) ? q.knowledge.slice(0, 2).join(" · ") : ""))}</span>
        <span>${q.answer ? "含答案" : "无答案"}</span>
      </div>
    `;

    const checkbox = card.querySelector(".q-check");
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        state.basket.set(q.id, q);
      } else {
        state.basket.delete(q.id);
      }
      card.classList.toggle("is-picked", checkbox.checked);
      renderBasket();
    });

    card.querySelector(".q-quick-insert").addEventListener("click", () => {
      executeInsertQuestions([q.id], q.title || `同砚题目-${q.id}`);
    });

    listEl.appendChild(card);
  }
}

function renderBasket() {
  const count = state.basket.size;
  $("basket-count").textContent = String(count);
  $("btn-insert-ooxml").disabled = count === 0;
  $("btn-download-docx").disabled = count === 0;

  const ul = $("basket-items");
  ul.innerHTML = "";
  for (const [id, q] of state.basket.entries()) {
    const li = document.createElement("li");
    li.className = "basket-item";
    const preview = (q.stem || "").replace(/\s+/g, " ").slice(0, 42);
    li.innerHTML = `
      <span class="basket-item-text">#${id} ${escapeHtml(preview)}</span>
      <button type="button" class="link-btn">移除</button>
    `;
    li.querySelector("button").addEventListener("click", () => {
      state.basket.delete(id);
      renderBasket();
      renderQuestionList();
    });
    ul.appendChild(li);
  }
}

async function executeInsertQuestions(questionIds, customTitle) {
  if (!questionIds || questionIds.length === 0) return;
  const insertBtn = $("btn-insert-ooxml");
  const prevText = insertBtn.textContent;
  insertBtn.disabled = true;
  insertBtn.textContent = "正在生成原生公式并插入…";

  try {
    const withAnswer = $("opt-with-answer").checked;
    const allowMissingAssets = $("opt-allow-missing-assets").checked;
    const title = (customTitle || $("export-title").value.trim() || "同砚题目").slice(0, 120);

    const exported = await state.client.exportOoxml({
      question_ids: questionIds,
      title,
      with_answer: withAnswer,
      allow_missing_assets: allowMissingAssets,
      include_docx_base64: true,
    });

    const outcome = await insertQuestionOoxml(exported);
    const warnings = outcome.warnings || [];
    if (warnings.length > 0) {
      const warnText = warnings.map((w) => w.message).join("；");
      showToast(`${outcome.message}（提示：${warnText}）`, "warn", 7000);
    } else {
      showToast(outcome.message, "ok", 4500);
    }
  } catch (err) {
    showToast(`插题失败：${err.message}`, "error", 6500);
  } finally {
    insertBtn.textContent = prevText;
    insertBtn.disabled = state.basket.size === 0;
  }
}

async function executeDownloadDocx() {
  const questionIds = Array.from(state.basket.keys());
  if (questionIds.length === 0) return;
  const btn = $("btn-download-docx");
  btn.disabled = true;
  try {
    const title = $("export-title").value.trim() || "同砚题目";
    const bytes = await state.client.exportDocx({
      question_ids: questionIds,
      title,
      with_answer: $("opt-with-answer").checked,
      allow_missing_assets: $("opt-allow-missing-assets").checked,
    });
    triggerDocxDownload(bytes, `${title}.docx`, window);
    showToast(`已下载 ${title}.docx`, "ok");
  } catch (err) {
    showToast(`导出 .docx 失败：${err.message}`, "error", 6000);
  } finally {
    btn.disabled = state.basket.size === 0;
  }
}

// ==================== 反向入库 ====================

function renderReverseOptionsEditor() {
  const container = $("reverse-options-list");
  container.innerHTML = "";
  state.reverseOptions.forEach((value, idx) => {
    const letter = String.fromCharCode(65 + idx);
    const row = document.createElement("div");
    row.className = "opt-row";
    row.innerHTML = `
      <span class="opt-letter">${letter}.</span>
      <input type="text" class="input input-sm" value="${escapeHtml(value)}" placeholder="选项 ${letter} 内容" />
      <button type="button" class="btn btn-ghost btn-sm" title="删除此选项">×</button>
    `;
    const input = row.querySelector("input");
    input.addEventListener("input", () => {
      state.reverseOptions[idx] = input.value;
    });
    row.querySelector("button").addEventListener("click", () => {
      state.reverseOptions.splice(idx, 1);
      renderReverseOptionsEditor();
    });
    container.appendChild(row);
  });
}

function applyParsedDraft(draft) {
  $("reverse-type").value = draft.type || "answer";
  $("reverse-difficulty").value = String(draft.difficulty || 3);
  $("reverse-stem").value = draft.stem || "";
  $("reverse-answer").value = draft.answer || "";
  $("reverse-analysis").value = draft.analysis || "";
  $("reverse-source").value = draft.source || "";
  state.reverseOptions = Array.isArray(draft.options) ? [...draft.options] : [];
  renderReverseOptionsEditor();

  const warnBox = $("reverse-parse-warnings");
  if (draft.warnings && draft.warnings.length > 0) {
    warnBox.textContent = draft.warnings.join("；");
    warnBox.hidden = false;
  } else {
    warnBox.hidden = true;
  }
  $("similar-results").hidden = true;
}

async function readSelectionAndParse() {
  try {
    const content = await getSelectedContent();
    if (!content.text && !content.ooxml) {
      $("raw-selection-details").open = true;
      showToast("未检测到文档选区内容，请先在 Word / WPS 中选中题目，或直接粘贴到原始文本框", "warn", 5500);
      return;
    }
    $("reverse-raw-input").value = content.text || content.ooxml;
    const draft = parseQuestionFromSelection(content);
    applyParsedDraft(draft);
    showToast(`已解析选中题目（识别题型：${TYPE_LABELS[draft.type] || draft.type}）`, "ok");
  } catch (err) {
    showToast(`读取文档选区失败：${err.message}`, "error", 6000);
  }
}

async function runSimilarCheck() {
  if (!state.client.isConfigured()) {
    showToast("请先在「连接设置」中连接同砚", "warn");
    return;
  }
  const stem = $("reverse-stem").value.trim();
  if (!stem) {
    showToast("请先读取或填写题干后再查重", "warn");
    return;
  }
  const box = $("similar-results");
  box.hidden = false;
  box.innerHTML = `<div class="muted-text">正在检索相似题…</div>`;
  try {
    const spaceId = $("reverse-space").value ? Number($("reverse-space").value) : undefined;
    const res = await state.client.findSimilarQuestions({ text: stem, space_id: spaceId, limit: 5 });
    const items = Array.isArray(res.items) ? res.items : [];
    if (items.length === 0) {
      box.innerHTML = `<div class="toast-bar is-ok" style="margin:0">未发现相似重复题目，可以放心入库。</div>`;
      return;
    }
    box.innerHTML = `
      <div class="warn-box" style="margin:0">发现 ${items.length} 道相似题，请确认是否重复录入：</div>
      ${items
        .map(
          (item) => `
          <div class="similar-item">
            <strong>#${item.id} · ${escapeHtml(item.type_label || TYPE_LABELS[item.type] || item.type)}</strong>
            <div>${escapeHtml((item.stem || "").slice(0, 140))}</div>
          </div>
        `,
        )
        .join("")}
    `;
  } catch (err) {
    box.innerHTML = `<div class="warn-box" style="margin:0">查重失败：${escapeHtml(err.message)}</div>`;
  }
}

async function saveReversedQuestion(event) {
  event.preventDefault();
  if (!state.client.isConfigured()) {
    showToast("请先在「连接设置」中连接同砚", "warn");
    switchTab("connect");
    return;
  }
  const catalogId = Number($("reverse-catalog").value);
  if (!Number.isInteger(catalogId) || catalogId <= 0) {
    showToast("请选择目标私有空间和目录", "warn");
    return;
  }
  const stem = $("reverse-stem").value.trim();
  if (!stem) {
    showToast("题干不能为空", "warn");
    return;
  }

  const btn = $("btn-save-question");
  btn.disabled = true;
  try {
    const cleanedOptions = state.reverseOptions.map((o) => o.trim()).filter(Boolean);
    const payload = {
      catalog_id: catalogId,
      type: $("reverse-type").value || "answer",
      difficulty: Number($("reverse-difficulty").value) || 3,
      stem,
      ...(cleanedOptions.length > 0 ? { options: cleanedOptions } : {}),
      answer: $("reverse-answer").value.trim(),
      analysis: $("reverse-analysis").value.trim(),
      source: $("reverse-source").value.trim(),
    };
    const res = await state.client.createQuestion(payload);
    const createdId = res?.question?.id;
    showToast(`入库成功！已保存为题目 #${createdId ?? ""}`, "ok", 5500);
    $("similar-results").hidden = true;
  } catch (err) {
    showToast(`保存失败：${err.message}`, "error", 6500);
  } finally {
    btn.disabled = false;
  }
}

// ==================== 连接模式（PAT / OAuth2 PKCE / 桌面桥接） ====================

function switchAuthMode(mode) {
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.authMode === mode);
  });
  document.querySelectorAll(".auth-pane").forEach((pane) => {
    pane.hidden = pane.id !== `auth-pane-${mode}`;
  });
}

async function startPkceFlow() {
  try {
    const baseUrl = normalizeBaseUrl($("pkce-base-url").value);
    const clientId = $("pkce-client-id").value.trim();
    const redirectUri = $("pkce-redirect-uri").value.trim();
    const pair = await generatePkcePair();
    const authUrl = buildAuthorizeUrl({
      baseUrl,
      clientId,
      redirectUri,
      scopes: DEFAULT_OFFICE_ADDIN_SCOPES,
      codeChallenge: pair.challenge,
      state: pair.state,
    });

    const pending = { baseUrl, clientId, redirectUri, verifier: pair.verifier, state: pair.state };
    sessionStorage.setItem(STORAGE_PKCE_KEY, JSON.stringify(pending));
    localStorage.setItem(STORAGE_PKCE_KEY, JSON.stringify(pending));

    $("pkce-auth-url").value = authUrl;
    $("pkce-exchange-box").hidden = false;

    if (window.Office?.context?.ui?.displayDialogAsync) {
      window.Office.context.ui.displayDialogAsync(authUrl, { height: 68, width: 46 }, (asyncResult) => {
        if (asyncResult.status !== window.Office.AsyncResultStatus.Succeeded) {
          window.open(authUrl, "_blank", "noopener");
        }
      });
    } else {
      window.open(authUrl, "_blank", "noopener");
    }
    showToast("已生成 S256 授权链接，完成登录后可自动回跳或粘贴回调 URL 换取令牌", "ok", 6000);
  } catch (err) {
    showToast(err.message, "error", 5000);
  }
}

async function finishPkceExchange(rawCallbackInput) {
  let pending = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(STORAGE_PKCE_KEY) || localStorage.getItem(STORAGE_PKCE_KEY) || "null");
  } catch {
    pending = null;
  }
  if (!pending?.verifier) {
    showToast("未找到待完成的 PKCE 会话，请先点击「生成 S256 授权链接并登录」", "warn");
    return;
  }
  const cb = parseAuthorizationCallback(rawCallbackInput);
  if (cb.error) {
    showToast(`OAuth 授权被拒绝：${cb.errorDescription || cb.error}`, "error", 6000);
    return;
  }
  if (!cb.code) {
    showToast("未解析到有效的授权码 code", "warn");
    return;
  }
  if (cb.state && cb.state !== pending.state) {
    showToast("OAuth state 校验不匹配，已中止换取令牌", "error", 6000);
    return;
  }

  try {
    const tokenData = await exchangeAuthorizationCode({
      baseUrl: pending.baseUrl,
      clientId: pending.clientId,
      code: cb.code,
      redirectUri: pending.redirectUri,
      codeVerifier: pending.verifier,
    });
    sessionStorage.removeItem(STORAGE_PKCE_KEY);
    localStorage.removeItem(STORAGE_PKCE_KEY);
    await verifyAndBootstrapConnection("pkce", pending.baseUrl, tokenData.access_token, {
      clientId: pending.clientId,
    });
  } catch (err) {
    showToast(`换取令牌失败：${err.message}`, "error", 6000);
  }
}

async function probeLocalDesktopBridge() {
  try {
    const res = await fetch("/__inkmate/desktop-bridge", { cache: "no-store" });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || "本机未检测到正在运行的同砚桌面端 local-bridge.json");
    }
    const bridge = parseDesktopBridgeJson(await res.json());
    $("desktop-base-url").value = bridge.api_base;
    $("desktop-token").value = bridge.token;
    showToast(`已探测到本机同砚桌面端（端口 ${bridge.port}），点击「测试并连接桌面端」即可使用`, "ok", 5000);
  } catch (err) {
    showToast(err.message, "warn", 5500);
  }
}

// ==================== 事件绑定与初始化 ====================

function bindEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll("[data-jump-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.jumpTab));
  });

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchAuthMode(btn.dataset.authMode));
  });

  // 搜索面板事件
  $("search-space").addEventListener("change", async (e) => {
    state.selectedSpaceId = Number(e.target.value) || null;
    if (state.selectedSpaceId) {
      await loadCatalogsForSearch(state.selectedSpaceId);
      await runQuestionSearch(1);
    }
  });

  $("btn-refresh-spaces").addEventListener("click", () => loadSpacesAndInitialData());

  $("btn-toggle-tree").addEventListener("click", () => {
    const tree = $("catalog-tree");
    tree.hidden = !tree.hidden;
    $("btn-toggle-tree").textContent = tree.hidden ? "展开目录树" : "收起目录树";
  });

  $("btn-clear-catalog").addEventListener("click", () => {
    state.selectedCatalogId = null;
    state.selectedCatalogName = "";
    updateSelectedCatalogChip();
    renderCatalogTree();
    runQuestionSearch(1);
  });

  $("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runQuestionSearch(1);
  });
  $("search-type").addEventListener("change", () => runQuestionSearch(1));
  $("search-difficulty").addEventListener("change", () => runQuestionSearch(1));

  $("btn-prev-page").addEventListener("click", () => {
    if (state.page > 1) runQuestionSearch(state.page - 1);
  });
  $("btn-next-page").addEventListener("click", () => {
    if (state.page < state.totalPages) runQuestionSearch(state.page + 1);
  });

  $("btn-select-page").addEventListener("click", () => {
    for (const q of state.questions) {
      state.basket.set(q.id, q);
    }
    renderBasket();
    renderQuestionList();
  });

  // 篮子交互
  $("btn-toggle-basket").addEventListener("click", () => {
    const drawer = $("basket-drawer");
    drawer.hidden = !drawer.hidden;
  });
  $("btn-clear-basket").addEventListener("click", () => {
    state.basket.clear();
    renderBasket();
    renderQuestionList();
  });
  $("btn-insert-ooxml").addEventListener("click", () => {
    executeInsertQuestions(Array.from(state.basket.keys()));
  });
  $("btn-download-docx").addEventListener("click", () => executeDownloadDocx());

  // 反向入库交互
  $("btn-read-selection").addEventListener("click", () => readSelectionAndParse());
  $("btn-reparse-raw").addEventListener("click", () => {
    const raw = $("reverse-raw-input").value;
    const draft = parseQuestionFromSelection(raw);
    applyParsedDraft(draft);
    showToast(`已重新解析（识别题型：${TYPE_LABELS[draft.type] || draft.type}）`, "ok");
  });
  $("reverse-space").addEventListener("change", async (e) => {
    state.reverseSpaceId = Number(e.target.value) || null;
    await loadCatalogsForReverse(state.reverseSpaceId);
  });
  $("btn-add-option").addEventListener("click", () => {
    if (state.reverseOptions.length >= 7) {
      showToast("最多支持 A–G 共 7 个选项", "warn");
      return;
    }
    state.reverseOptions.push("");
    renderReverseOptionsEditor();
  });
  $("btn-check-similar").addEventListener("click", () => runSimilarCheck());
  $("reverse-form").addEventListener("submit", (e) => saveReversedQuestion(e));

  // 连接设置交互
  $("btn-save-pat").addEventListener("click", async () => {
    try {
      await verifyAndBootstrapConnection("pat", $("pat-base-url").value, $("pat-token").value);
    } catch (err) {
      showToast(`连接失败：${err.message}`, "error", 6000);
    }
  });

  $("btn-start-pkce").addEventListener("click", () => startPkceFlow());
  $("btn-finish-pkce").addEventListener("click", () => finishPkceExchange($("pkce-callback-input").value));

  $("btn-probe-desktop").addEventListener("click", () => probeLocalDesktopBridge());
  $("desktop-bridge-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const bridge = parseDesktopBridgeJson(text);
      $("desktop-base-url").value = bridge.api_base;
      $("desktop-token").value = bridge.token;
      showToast(`已读取 local-bridge.json（端口 ${bridge.port}）`, "ok");
    } catch (err) {
      showToast(`读取桥接文件失败：${err.message}`, "error");
    }
  });
  $("btn-save-desktop").addEventListener("click", async () => {
    try {
      await verifyAndBootstrapConnection("desktop", $("desktop-base-url").value, $("desktop-token").value);
    } catch (err) {
      showToast(`桌面端连接失败：${err.message}`, "error", 6000);
    }
  });

  $("btn-disconnect").addEventListener("click", () => {
    state.connection = { mode: "pat", baseUrl: state.connection.baseUrl, token: "", clientId: "", userName: "" };
    state.client.setConfig({ baseUrl: "", token: "" });
    state.spaces = [];
    state.catalogTree = [];
    state.questions = [];
    state.basket.clear();
    localStorage.removeItem(STORAGE_CONN_KEY);
    updateConnectionUi();
    renderBasket();
    showToast("已断开连接并清除本机保存的令牌", "info");
  });
}

async function init() {
  initTheme();
  loadSavedConnection();
  bindEvents();
  updateHostBadge();
  updateConnectionUi();
  renderBasket();

  // 等待 Office.js / WPS 宿主就绪
  state.host = await waitForHostReady(window, 1500);
  updateHostBadge();

  // 检查 URL 参数（支持 WPS/Word 按钮直达 ?tab=reverse 或 OAuth2 回调 ?code=...）
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const oauthError = params.get("error");
  if (code || oauthError) {
    switchTab("connect");
    switchAuthMode("pkce");
    await finishPkceExchange(window.location.href);
    window.history.replaceState({}, "", `${window.location.origin}${window.location.pathname}`);
    return;
  }

  const initialTab = params.get("tab");
  if (initialTab && ["search", "reverse", "connect"].includes(initialTab)) {
    switchTab(initialTab);
  } else if (!state.client.isConfigured()) {
    switchTab("connect");
  }

  if (state.client.isConfigured()) {
    await loadSpacesAndInitialData();
  }
}

init();

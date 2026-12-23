// 同砚剪题助手 MV3 后台 Service Worker（同时兼容 Chrome / Edge / Firefox MV3）。
//
// 核心职责：
// 1. 注册右键菜单与快捷键（Alt+Shift+Q 区域截图 / Alt+Shift+S 无损提取）
// 2. 协调内容脚本框选、chrome.tabs.captureVisibleTab 与 OffscreenCanvas 裁剪
// 3. 严格执行双模式 AI 识图隔离：
//    - Mode A (cloud): 调用同砚 /api/open/v1/ai/ocr
//    - Mode B (byok):  后台直连用户配置的第三方 Base URL，仅从 chrome.storage.local 读 apiKey，
//                      绝不经过或转发至同砚服务器！
// 4. 处理 OAuth2 S256 PKCE 公开客户端授权流

import { recognizeQuestionWithByok, testByokConnection } from "./shared/byok-vision.js";
import {
  DEFAULT_OAUTH_SCOPES,
  InkmateOpenClient,
  buildAuthorizeUrl,
  exchangePublicAuthorizationCode,
  generatePkcePair,
  normalizeCloudOcrDraft,
} from "./shared/client.js";
import { cropDataUrlWithOffscreenCanvas, dataUrlToBlob } from "./shared/crop.js";
import {
  loadAiConfig,
  loadConnectionConfig,
  resolveActiveConnection,
  saveConnectionConfig,
  savePendingClip,
} from "./shared/storage.js";

const ext = globalThis.browser ?? globalThis.chrome;

const MENU_IDS = Object.freeze({
  SNIP: "inkmate-snip-region",
  CLIP_SELECTION: "inkmate-clip-selection",
  SAVE_VOCAB: "inkmate-save-vocab",
});

function setupContextMenus() {
  if (!ext?.contextMenus) return;
  try {
    ext.contextMenus.removeAll(() => {
      void ext.runtime?.lastError;
      ext.contextMenus.create({
        id: MENU_IDS.SNIP,
        title: "框选截图剪题到同砚",
        contexts: ["page", "image", "selection"],
      });
      ext.contextMenus.create({
        id: MENU_IDS.CLIP_SELECTION,
        title: "将选中内容剪题到同砚",
        contexts: ["selection"],
      });
      ext.contextMenus.create({
        id: MENU_IDS.SAVE_VOCAB,
        title: "收藏生词到同砚云端生词本",
        contexts: ["selection"],
      });
    });
  } catch {
    // 忽略部分环境下的重复注册异常
  }
}

function configureSidePanelBehavior() {
  try {
    if (ext?.sidePanel?.setPanelBehavior) {
      ext.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
    }
  } catch {
    // Firefox 使用 sidebar_action，无 sidePanel API
  }
}

/**
 * 同步在用户手势上下文内请求打开侧边栏（Chrome sidePanel.open 要求在 await 之前调用）。
 */
function openSidePanelInGesture(tab) {
  try {
    if (ext?.sidePanel?.open && tab?.windowId != null) {
      ext.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
      return;
    }
    if (globalThis.browser?.sidebarAction?.open) {
      globalThis.browser.sidebarAction.open().catch(() => {});
    }
  } catch {
    // 忽略非手势上下文打开失败
  }
}

async function getActiveTab() {
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  const tab = tabs?.[0];
  if (!tab?.id) {
    throw new Error("未找到当前活动标签页");
  }
  return tab;
}

function assertScriptableTab(tab) {
  const url = String(tab?.url || "");
  if (/^(chrome|edge|about|moz-extension|chrome-extension|view-source):/i.test(url)) {
    throw new Error("浏览器内置受保护页面不支持注入内容脚本，请在普通网页中使用或直接粘贴截图");
  }
}

async function ensureExtractorInjected(tabId) {
  await ext.scripting.executeScript({
    target: { tabId },
    files: ["src/content/extractor.js"],
  });
}

async function sendTabMessage(tabId, payload) {
  return await ext.tabs.sendMessage(tabId, payload);
}

async function captureVisibleTabPng(windowId) {
  return await ext.tabs.captureVisibleTab(windowId, { format: "png" });
}

function notifySidePanel(clip) {
  try {
    const maybePromise = ext.runtime.sendMessage({ type: "INKMATE_CLIP_READY", clip });
    if (maybePromise && typeof maybePromise.catch === "function") {
      maybePromise.catch(() => {});
    }
  } catch {
    // 侧边栏尚未打开时静默忽略，待其打开后会自动从 pendingClip 读取
  }
}

async function runRegionSnipFlow(tab) {
  const targetTab = tab?.id ? tab : await getActiveTab();
  assertScriptableTab(targetTab);
  await ensureExtractorInjected(targetTab.id);

  const selectionResult = await sendTabMessage(targetTab.id, { type: "INKMATE_START_REGION_SNIP" });
  if (!selectionResult?.ok) {
    return {
      ok: false,
      cancelled: Boolean(selectionResult?.cancelled),
      reason: selectionResult?.reason || "已取消框选截图",
    };
  }

  const fullPng = await captureVisibleTabPng(targetTab.windowId);
  const cropped = await cropDataUrlWithOffscreenCanvas(fullPng, selectionResult.rect);

  const clip = {
    mode: "snip",
    imageDataUrl: cropped.dataUrl,
    width: cropped.width,
    height: cropped.height,
    pageUrl: selectionResult.pageUrl || targetTab.url || "",
    pageTitle: selectionResult.pageTitle || targetTab.title || "",
  };
  await savePendingClip(clip);
  notifySidePanel(clip);
  return { ok: true, clip };
}

async function runSelectionExtractFlow(tab) {
  const targetTab = tab?.id ? tab : await getActiveTab();
  assertScriptableTab(targetTab);
  await ensureExtractorInjected(targetTab.id);

  const result = await sendTabMessage(targetTab.id, { type: "INKMATE_EXTRACT_SELECTION" });
  if (!result?.ok) {
    return { ok: false, reason: result?.reason || "未能从选中区域提取内容" };
  }

  const clip = {
    mode: "dom",
    markdown: result.markdown,
    formulaCount: result.formulaCount || 0,
    imageUrls: result.imageUrls || [],
    draft: result.draft,
    pageUrl: result.pageUrl || targetTab.url || "",
    pageTitle: result.pageTitle || targetTab.title || "",
  };
  await savePendingClip(clip);
  notifySidePanel(clip);
  return { ok: true, clip };
}

async function runWordCaptureFlow(tab, fallbackSelectionText = "") {
  const targetTab = tab?.id ? tab : await getActiveTab();
  let captured = null;
  try {
    assertScriptableTab(targetTab);
    await ensureExtractorInjected(targetTab.id);
    captured = await sendTabMessage(targetTab.id, { type: "INKMATE_CAPTURE_WORD" });
  } catch {
    captured = null;
  }

  if (!captured?.ok && fallbackSelectionText) {
    const clean = String(fallbackSelectionText).trim();
    captured = {
      ok: Boolean(clean),
      headword: clean.toLowerCase(),
      word: clean,
      context_sentence: "",
      pageUrl: targetTab.url || "",
      pageTitle: targetTab.title || "",
    };
  }

  if (!captured?.ok) {
    return { ok: false, reason: captured?.reason || "请先选中一个英语生词" };
  }

  const clip = {
    mode: "vocab",
    word: captured.word,
    headword: captured.headword,
    context_sentence: captured.context_sentence || "",
    pageUrl: captured.pageUrl || targetTab.url || "",
    pageTitle: captured.pageTitle || targetTab.title || "",
  };
  await savePendingClip(clip);
  notifySidePanel(clip);
  return { ok: true, clip };
}

/**
 * 双模式 AI 识图调度器（严守 BYOK 隔离红线）。
 */
async function handleRunOcr({ imageDataUrl, engineOverride, spaceId, catalogId }) {
  const [aiConfig, connConfig] = await Promise.all([loadAiConfig(), loadConnectionConfig()]);
  const activeConn = resolveActiveConnection(connConfig);
  const engine = engineOverride === "byok" || engineOverride === "cloud" ? engineOverride : aiConfig.engine;

  if (engine === "byok") {
    // Mode B：纯本机直连第三方视觉 API，绝不经过或转发给同砚服务端！
    const result = await recognizeQuestionWithByok({
      baseUrl: aiConfig.byok.baseUrl,
      apiKey: aiConfig.byok.apiKey,
      model: aiConfig.byok.model,
      customPrompt: aiConfig.byok.customPrompt,
      imageDataUrl,
      inkmateBaseUrl: activeConn.baseUrl,
    });
    return {
      ok: true,
      engine: "byok",
      draft: result.draft,
      drafts: [result.draft],
      creditsSpent: 0,
      model: result.model,
      providerOrigin: result.providerOrigin,
    };
  }

  // Mode A：同砚云端识图（POST /api/open/v1/ai/ocr）
  if (!activeConn.configured) {
    throw new Error("未配置同砚连接，请先点击右上角「设置」填写 PAT / PKCE 登录或桌面桥接");
  }
  const client = new InkmateOpenClient({
    baseUrl: activeConn.baseUrl,
    token: activeConn.token,
  });
  const blob = dataUrlToBlob(imageDataUrl);
  const raw = await client.ocrImageCloud({
    file: blob,
    filename: "snip.png",
    space_id: spaceId || undefined,
    catalog_id: catalogId || undefined,
  });
  const normalized = normalizeCloudOcrDraft(raw);
  return {
    ok: true,
    engine: "cloud",
    draft: normalized.draft,
    drafts: normalized.drafts,
    creditsSpent: normalized.creditsSpent,
  };
}

async function handleLaunchPkceAuth({ baseUrl, clientId }) {
  if (!ext?.identity?.launchWebAuthFlow || !ext?.identity?.getRedirectURL) {
    throw new Error("当前浏览器环境不支持 chrome.identity.launchWebAuthFlow");
  }
  const cleanBase = String(baseUrl || "").trim().replace(/\/+$/, "");
  const cleanClientId = String(clientId || "inkmate-browser-extension").trim();
  if (!cleanBase) throw new Error("请先填写同砚服务地址");

  const redirectUri = ext.identity.getRedirectURL("callback");
  const { verifier, challenge, state } = await generatePkcePair();
  const authUrl = buildAuthorizeUrl({
    baseUrl: cleanBase,
    clientId: cleanClientId,
    redirectUri,
    scopes: DEFAULT_OAUTH_SCOPES,
    codeChallenge: challenge,
    state,
  });

  const callbackUrl = await ext.identity.launchWebAuthFlow({
    url: authUrl,
    interactive: true,
  });
  if (!callbackUrl) {
    throw new Error("未收到授权回调地址，登录已取消");
  }

  const parsed = new URL(callbackUrl);
  const returnedError = parsed.searchParams.get("error");
  if (returnedError) {
    throw new Error(parsed.searchParams.get("error_description") || `授权失败：${returnedError}`);
  }
  const returnedState = parsed.searchParams.get("state");
  if (returnedState !== state) {
    throw new Error("OAuth state 校验失败，请重试登录");
  }
  const code = parsed.searchParams.get("code");
  if (!code) {
    throw new Error("回调地址中缺少 authorization code");
  }

  const tokenData = await exchangePublicAuthorizationCode({
    baseUrl: cleanBase,
    clientId: cleanClientId,
    code,
    redirectUri,
    codeVerifier: verifier,
  });

  await saveConnectionConfig({
    authMode: "pkce",
    baseUrl: cleanBase,
    oauthClientId: cleanClientId,
    oauthAccessToken: tokenData.access_token,
    oauthRefreshToken: tokenData.refresh_token || "",
    oauthExpiresAt: tokenData.expires_in ? Date.now() + Number(tokenData.expires_in) * 1000 : 0,
  });

  const client = new InkmateOpenClient({ baseUrl: cleanBase, token: tokenData.access_token });
  const me = await client.getMe();
  return {
    ok: true,
    user: me.user,
    scope: tokenData.scope || "",
  };
}

// --- 事件监听器注册 ---

if (ext?.runtime?.onInstalled) {
  ext.runtime.onInstalled.addListener(() => {
    setupContextMenus();
    configureSidePanelBehavior();
  });
}

if (ext?.runtime?.onStartup) {
  ext.runtime.onStartup.addListener(() => {
    configureSidePanelBehavior();
  });
}

if (ext?.action?.onClicked) {
  ext.action.onClicked.addListener((tab) => {
    openSidePanelInGesture(tab);
  });
}

if (ext?.contextMenus?.onClicked) {
  ext.contextMenus.onClicked.addListener((info, tab) => {
    // 必须在任何 await 前调用，以满足 Chrome sidePanel 用户手势约束
    openSidePanelInGesture(tab);
    if (info.menuItemId === MENU_IDS.SNIP) {
      runRegionSnipFlow(tab).catch(() => {});
    } else if (info.menuItemId === MENU_IDS.CLIP_SELECTION) {
      runSelectionExtractFlow(tab).catch(() => {});
    } else if (info.menuItemId === MENU_IDS.SAVE_VOCAB) {
      runWordCaptureFlow(tab, info.selectionText || "").catch(() => {});
    }
  });
}

if (ext?.commands?.onCommand) {
  ext.commands.onCommand.addListener((command, maybeTab) => {
    if (maybeTab) openSidePanelInGesture(maybeTab);
    (async () => {
      const tab = maybeTab?.id ? maybeTab : await getActiveTab().catch(() => null);
      if (!tab) return;
      if (!maybeTab) openSidePanelInGesture(tab);
      if (command === "start-region-snip") {
        await runRegionSnipFlow(tab);
      } else if (command === "clip-selection") {
        await runSelectionExtractFlow(tab);
      }
    })().catch(() => {});
  });
}

if (ext?.runtime?.onMessage) {
  ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    const dispatch = async () => {
      switch (message.type) {
        case "START_SNIP_FROM_PANEL":
          return await runRegionSnipFlow();

        case "EXTRACT_SELECTION_FROM_PANEL":
          return await runSelectionExtractFlow();

        case "CAPTURE_WORD_FROM_PANEL":
          return await runWordCaptureFlow();

        case "DETECT_OVERLEAF": {
          const tab = await getActiveTab();
          assertScriptableTab(tab);
          await ensureExtractorInjected(tab.id);
          return await sendTabMessage(tab.id, { type: "INKMATE_DETECT_OVERLEAF" });
        }

        case "INSERT_INTO_OVERLEAF": {
          const tab = await getActiveTab();
          assertScriptableTab(tab);
          await ensureExtractorInjected(tab.id);
          return await sendTabMessage(tab.id, {
            type: "INKMATE_INSERT_OVERLEAF",
            latex: message.latex,
          });
        }

        case "RUN_OCR":
          return await handleRunOcr(message);

        case "TEST_BYOK_CONNECTION": {
          const conn = resolveActiveConnection(await loadConnectionConfig());
          return await testByokConnection({
            baseUrl: message.baseUrl,
            apiKey: message.apiKey,
            model: message.model,
            inkmateBaseUrl: conn.baseUrl,
          });
        }

        case "TEST_INKMATE_CONNECTION": {
          const client = new InkmateOpenClient({
            baseUrl: message.baseUrl,
            token: message.token,
          });
          const [me, spaces] = await Promise.all([client.getMe(), client.listSpaces()]);
          const writableCount = (spaces.items || []).filter((s) => !s.readonly).length;
          return {
            ok: true,
            user: me.user,
            totalSpaces: spaces.total ?? (spaces.items || []).length,
            writableSpaces: writableCount,
          };
        }

        case "LAUNCH_PKCE_AUTH":
          return await handleLaunchPkceAuth(message);

        default:
          return { ok: false, reason: `未知消息类型：${message.type}` };
      }
    };

    dispatch()
      .then((res) => sendResponse(res))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error?.message || String(error),
          code: error?.code || "",
        });
      });
    return true;
  });
}

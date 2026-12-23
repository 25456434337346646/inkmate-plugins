// 同砚剪题助手设置页主逻辑：连接管理 + 双模式 AI 引擎（BYOK 仅存 storage.local）。

import { BYOK_PROVIDER_PRESETS } from "../shared/byok-vision.js";
import { parseBridgeJsonText } from "../shared/client.js";
import {
  clearByokApiKey,
  loadAiConfig,
  loadConnectionConfig,
  loadWorkspaceMemory,
  saveAiConfig,
  saveConnectionConfig,
  saveWorkspaceMemory,
} from "../shared/storage.js";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let currentAuthMode = "pat";
let currentByokPreset = "openai";

function showGlobalBanner(message, kind = "success") {
  const el = $("globalBanner");
  el.textContent = message;
  el.className = `banner ${kind}`;
  el.classList.remove("hidden");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), 4500);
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
  document.documentElement.dataset.theme = theme === "light" || theme === "dark" ? theme : "auto";
}

function setAuthTab(mode) {
  currentAuthMode = mode === "pkce" || mode === "desktop" ? mode : "pat";
  document.querySelectorAll(".auth-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.auth === currentAuthMode);
  });
  $("authPanelPat").classList.toggle("hidden", currentAuthMode !== "pat");
  $("authPanelPkce").classList.toggle("hidden", currentAuthMode !== "pkce");
  $("authPanelDesktop").classList.toggle("hidden", currentAuthMode !== "desktop");
}

function renderByokPresets() {
  const wrap = $("byokPresetButtons");
  wrap.innerHTML = "";
  for (const preset of BYOK_PROVIDER_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-chip${preset.id === currentByokPreset ? " active" : ""}`;
    btn.textContent = preset.label;
    btn.title = preset.note;
    btn.addEventListener("click", () => {
      currentByokPreset = preset.id;
      if (preset.baseUrl) $("byokBaseUrl").value = preset.baseUrl;
      if (preset.model) $("byokModel").value = preset.model;
      renderByokPresets();
    });
    wrap.appendChild(btn);
  }
}

async function hydrateAll() {
  const [conn, ai, memory] = await Promise.all([
    loadConnectionConfig(),
    loadAiConfig(),
    loadWorkspaceMemory(),
  ]);

  applyTheme(memory.theme);
  setAuthTab(conn.authMode);

  $("patBaseUrl").value = conn.baseUrl || "https://tiku.inkmate.app";
  $("patToken").value = conn.patToken || "";

  $("pkceBaseUrl").value = conn.baseUrl || "https://tiku.inkmate.app";
  $("pkceClientId").value = conn.oauthClientId || "inkmate-browser-extension";
  const redirectUri = ext?.identity?.getRedirectURL
    ? ext.identity.getRedirectURL("callback")
    : "（当前环境无 extension identity API）";
  $("pkceRedirectUri").value = redirectUri;
  $("pkceStatusText").textContent = conn.oauthAccessToken
    ? "已保存本机 OAuth 访问令牌"
    : "尚未通过 PKCE 登录";

  $("desktopBaseUrl").value = conn.desktopBaseUrl || "http://127.0.0.1:19527";
  $("desktopToken").value = conn.desktopToken || "";

  // AI 设置
  $("radioEngineCloud").checked = ai.engine !== "byok";
  $("radioEngineByok").checked = ai.engine === "byok";
  currentByokPreset = ai.byok.preset || "openai";
  renderByokPresets();
  $("byokBaseUrl").value = ai.byok.baseUrl || "";
  $("byokModel").value = ai.byok.model || "";
  $("byokApiKey").value = ai.byok.apiKey || "";
  $("byokCustomPrompt").value = ai.byok.customPrompt || "";

  // 通用偏好
  $("prefTheme").value = memory.theme || "auto";
  $("prefAutoDedup").checked = memory.autoDedup !== false;
}

function collectConnectionPatch() {
  const sharedBaseUrl =
    currentAuthMode === "pkce" ? $("pkceBaseUrl").value.trim() : $("patBaseUrl").value.trim();
  return {
    authMode: currentAuthMode,
    baseUrl: sharedBaseUrl || "https://tiku.inkmate.app",
    patToken: $("patToken").value.trim(),
    oauthClientId: $("pkceClientId").value.trim() || "inkmate-browser-extension",
    desktopBaseUrl: $("desktopBaseUrl").value.trim() || "http://127.0.0.1:19527",
    desktopToken: $("desktopToken").value.trim(),
  };
}

function bindEvents() {
  // 切换连接方式 Tab
  document.querySelectorAll(".auth-tab").forEach((btn) => {
    btn.addEventListener("click", () => setAuthTab(btn.dataset.auth));
  });

  // 密码框明暗文切换
  document.querySelectorAll("[data-toggle-secret]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = $(btn.dataset.toggleSecret);
      if (!target) return;
      const showing = target.type === "text";
      target.type = showing ? "password" : "text";
      btn.textContent = showing ? "显示" : "隐藏";
    });
  });

  // 复制 PKCE 回调地址
  $("btnCopyRedirect").addEventListener("click", async () => {
    await navigator.clipboard.writeText($("pkceRedirectUri").value);
    showGlobalBanner("已复制扩展 OAuth Redirect URI", "success");
  });

  // 发起 PKCE 授权登录
  $("btnLaunchPkce").addEventListener("click", async () => {
    const btn = $("btnLaunchPkce");
    btn.disabled = true;
    try {
      const res = await sendBgMessage({
        type: "LAUNCH_PKCE_AUTH",
        baseUrl: $("pkceBaseUrl").value.trim(),
        clientId: $("pkceClientId").value.trim() || "inkmate-browser-extension",
      });
      if (!res?.ok) {
        throw new Error(res?.error || "PKCE 授权登录失败");
      }
      $("pkceStatusText").textContent = `已登录：${res.user?.display_name || "同砚用户"}`;
      showGlobalBanner(`OAuth2 PKCE 登录成功：${res.user?.display_name || ""}`, "success");
    } catch (error) {
      showGlobalBanner(error.message || "PKCE 登录失败", "error");
    } finally {
      btn.disabled = false;
    }
  });

  // 清除 PKCE 令牌
  $("btnClearPkce").addEventListener("click", async () => {
    await saveConnectionConfig({
      oauthAccessToken: "",
      oauthRefreshToken: "",
      oauthExpiresAt: 0,
    });
    $("pkceStatusText").textContent = "已清除本机 OAuth 令牌";
    showGlobalBanner("已清除本机保存的 OAuth 令牌", "success");
  });

  // 解析 local-bridge.json 文本或文件
  const applyBridgeText = (text) => {
    try {
      const parsed = parseBridgeJsonText(text);
      $("desktopBaseUrl").value = parsed.desktopBaseUrl;
      $("desktopToken").value = parsed.desktopToken;
      showGlobalBanner(`已解析本机桌面端桥接信息（端口 ${parsed.port || "自动"}），请点击保存连接设置`, "success");
    } catch (error) {
      showGlobalBanner(error.message, "error");
    }
  };
  $("btnParseBridgeJson").addEventListener("click", () => applyBridgeText($("bridgeJsonPaste").value));
  $("inputBridgeFile").addEventListener("change", (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        $("bridgeJsonPaste").value = reader.result;
        applyBridgeText(reader.result);
      }
    };
    reader.readAsText(file, "utf-8");
    event.target.value = "";
  });

  // 保存同砚连接
  $("btnSaveConnection").addEventListener("click", async () => {
    await saveConnectionConfig(collectConnectionPatch());
    showGlobalBanner("同砚连接设置已保存（令牌仅保存在本机 storage.local）", "success");
  });

  // 测试同砚连接
  $("btnTestInkmate").addEventListener("click", async () => {
    const out = $("connTestResult");
    const btn = $("btnTestInkmate");
    out.className = "test-result";
    out.textContent = "正在连接同砚 Open API v1…";
    btn.disabled = true;

    try {
      const saved = await saveConnectionConfig(collectConnectionPatch());
      const baseUrl = saved.authMode === "desktop" ? saved.desktopBaseUrl : saved.baseUrl;
      const token =
        saved.authMode === "desktop"
          ? saved.desktopToken
          : saved.authMode === "pkce"
            ? saved.oauthAccessToken
            : saved.patToken;
      if (!token) {
        throw new Error("请先填写令牌或完成 PKCE 登录");
      }
      const res = await sendBgMessage({
        type: "TEST_INKMATE_CONNECTION",
        baseUrl,
        token,
      });
      if (!res?.ok) {
        throw new Error(res?.error || "连接失败");
      }
      out.className = "test-result ok";
      out.textContent = `连接成功！用户：${res.user?.display_name || "未知"} · 可写空间 ${res.writableSpaces}/${res.totalSpaces}`;
    } catch (error) {
      out.className = "test-result err";
      out.textContent = error.message || "同砚连接测试失败";
    } finally {
      btn.disabled = false;
    }
  });

  // 保存 AI 引擎设置（apiKey 严格仅写入 storage.local）
  $("btnSaveAi").addEventListener("click", async () => {
    const engine = $("radioEngineByok").checked ? "byok" : "cloud";
    await saveAiConfig({
      engine,
      byok: {
        preset: currentByokPreset,
        baseUrl: $("byokBaseUrl").value.trim(),
        model: $("byokModel").value.trim(),
        apiKey: $("byokApiKey").value.trim(),
        customPrompt: $("byokCustomPrompt").value.trim(),
      },
    });
    showGlobalBanner(
      engine === "byok"
        ? "AI 设置已保存：已启用自带第三方 API（Key 仅保存在本机 storage.local，绝不同步云端）"
        : "AI 设置已保存：默认使用同砚云端识图",
      "success",
    );
  });

  // 测试第三方 BYOK 连接（直接发往第三方，绝不经过同砚服务器）
  $("btnTestByok").addEventListener("click", async () => {
    const out = $("byokTestResult");
    const btn = $("btnTestByok");
    out.className = "test-result";
    out.textContent = "正在从本机直连第三方接口…";
    btn.disabled = true;

    try {
      const res = await sendBgMessage({
        type: "TEST_BYOK_CONNECTION",
        baseUrl: $("byokBaseUrl").value.trim(),
        apiKey: $("byokApiKey").value.trim(),
        model: $("byokModel").value.trim(),
      });
      if (!res?.ok) {
        throw new Error(res?.error || "第三方接口测试失败");
      }
      out.className = "test-result ok";
      out.textContent = `直连成功（${res.providerOrigin} · ${res.latencyMs}ms · 回复：${res.preview || "OK"}）`;
    } catch (error) {
      out.className = "test-result err";
      out.textContent = error.message || "第三方接口测试失败";
    } finally {
      btn.disabled = false;
    }
  });

  // 彻底清除本机 BYOK API Key
  $("btnClearByokKey").addEventListener("click", async () => {
    await clearByokApiKey();
    $("byokApiKey").value = "";
    $("byokTestResult").className = "test-result";
    $("byokTestResult").textContent = "已从本机 storage.local 彻底清除第三方 API Key";
    showGlobalBanner("已彻底清除本机保存的第三方 API Key", "success");
  });

  // 保存通用偏好
  $("btnSavePrefs").addEventListener("click", async () => {
    const theme = $("prefTheme").value;
    const autoDedup = $("prefAutoDedup").checked;
    await saveWorkspaceMemory({ theme, autoDedup });
    applyTheme(theme);
    $("prefSaveStatus").className = "test-result ok";
    $("prefSaveStatus").textContent = "通用偏好已保存";
  });
}

bindEvents();
hydrateAll().catch((err) => showGlobalBanner(err?.message || "加载设置失败", "error"));

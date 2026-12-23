// 扩展持久化存储抽象层。
//
// 安全红线：
// - 所有敏感凭据（第三方 BYOK API Key、PAT tku_ 令牌、OAuth access/refresh token、桌面桥接令牌）
//   严格仅写入 `storage.local`，绝不写入 `storage.sync`！
// - 非敏感偏好（服务地址、鉴权方式、AI 引擎选择、BYOK 模型与端点地址、上次使用的空间/目录）
//   优先写入 `storage.sync`（不可用时回退至 `storage.local`）。

export const STORAGE_KEYS = Object.freeze({
  // sync（仅非敏感偏好）
  CONNECTION_PREFS: "inkmate_connection_prefs_v1",
  AI_PREFS: "inkmate_ai_prefs_v1",
  WORKSPACE_MEMORY: "inkmate_workspace_memory_v1",
  // local（严格本机，永不云同步）
  CONNECTION_SECRETS: "inkmate_connection_secrets_local_v1",
  BYOK_API_KEY: "inkmate_byok_api_key_local_v1",
  PENDING_CLIP: "inkmate_pending_clip_local_v1",
});

export const DEFAULT_CONNECTION_CONFIG = Object.freeze({
  authMode: "pat", // "pat" | "pkce" | "desktop"
  baseUrl: "https://tiku.inkmate.app",
  oauthClientId: "inkmate-browser-extension",
  desktopBaseUrl: "http://127.0.0.1:19527",
  // 以下字段严格仅存 storage.local
  patToken: "",
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthExpiresAt: 0,
  desktopToken: "",
});

export const DEFAULT_AI_CONFIG = Object.freeze({
  engine: "cloud", // "cloud" | "byok"
  byok: Object.freeze({
    preset: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    customPrompt: "",
    // 严格仅存 storage.local，绝不进入 storage.sync
    apiKey: "",
  }),
});

export const DEFAULT_WORKSPACE_MEMORY = Object.freeze({
  lastSpaceId: null,
  lastCatalogId: null,
  lastCatalogName: "",
  theme: "auto", // "auto" | "light" | "dark"
  autoDedup: true,
});

function wrapArea(area) {
  return {
    async get(keys) {
      if (!area) return {};
      if (area.get.length <= 1) {
        const result = area.get(keys);
        if (result && typeof result.then === "function") return await result;
      }
      return await new Promise((resolve, reject) => {
        try {
          area.get(keys, (items) => {
            const err = globalThis.chrome?.runtime?.lastError;
            if (err) reject(new Error(err.message));
            else resolve(items || {});
          });
        } catch (error) {
          reject(error);
        }
      });
    },
    async set(items) {
      if (!area) return;
      if (area.set.length <= 1) {
        const result = area.set(items);
        if (result && typeof result.then === "function") {
          await result;
          return;
        }
      }
      await new Promise((resolve, reject) => {
        try {
          area.set(items, () => {
            const err = globalThis.chrome?.runtime?.lastError;
            if (err) reject(new Error(err.message));
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    },
    async remove(keys) {
      if (!area) return;
      if (area.remove.length <= 1) {
        const result = area.remove(keys);
        if (result && typeof result.then === "function") {
          await result;
          return;
        }
      }
      await new Promise((resolve, reject) => {
        try {
          area.remove(keys, () => {
            const err = globalThis.chrome?.runtime?.lastError;
            if (err) reject(new Error(err.message));
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    },
  };
}

/**
 * 创建内存存储适配器（单元测试或无 chrome.storage 环境回退）。
 */
export function createMemoryStorageBackend() {
  const makeStore = () => {
    const data = Object.create(null);
    return {
      data,
      async get(keys) {
        const out = {};
        const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys || data);
        for (const k of list) {
          if (Object.prototype.hasOwnProperty.call(data, k)) {
            out[k] = structuredClone(data[k]);
          }
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          data[k] = structuredClone(v);
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {
          delete data[k];
        }
      },
    };
  };
  return {
    local: makeStore(),
    sync: makeStore(),
  };
}

let fallbackMemoryBackend = null;

export function getStorageBackend(override) {
  if (override?.local) {
    return {
      local: wrapArea(override.local),
      sync: override.sync ? wrapArea(override.sync) : null,
    };
  }
  const extStorage = globalThis.browser?.storage ?? globalThis.chrome?.storage;
  if (extStorage?.local) {
    return {
      local: wrapArea(extStorage.local),
      sync: extStorage.sync ? wrapArea(extStorage.sync) : null,
    };
  }
  if (!fallbackMemoryBackend) {
    fallbackMemoryBackend = createMemoryStorageBackend();
  }
  return fallbackMemoryBackend;
}

async function readPrefs(backend, key) {
  if (backend.sync) {
    try {
      const synced = await backend.sync.get([key]);
      if (synced && synced[key] !== undefined) return synced[key];
    } catch {
      // Firefox 临时扩展或禁用同步时平滑回退到 storage.local
    }
  }
  const local = await backend.local.get([key]);
  return local?.[key];
}

async function writePrefs(backend, key, value) {
  if (backend.sync) {
    try {
      await backend.sync.set({ [key]: value });
      return;
    } catch {
      // 回退到 local
    }
  }
  await backend.local.set({ [key]: value });
}

export function normalizeBaseUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

export async function loadConnectionConfig(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const [prefs, localSecrets] = await Promise.all([
    readPrefs(backend, STORAGE_KEYS.CONNECTION_PREFS),
    backend.local.get([STORAGE_KEYS.CONNECTION_SECRETS]),
  ]);
  const p = prefs && typeof prefs === "object" ? prefs : {};
  const s =
    localSecrets?.[STORAGE_KEYS.CONNECTION_SECRETS] &&
    typeof localSecrets[STORAGE_KEYS.CONNECTION_SECRETS] === "object"
      ? localSecrets[STORAGE_KEYS.CONNECTION_SECRETS]
      : {};

  const authMode = p.authMode === "pkce" || p.authMode === "desktop" ? p.authMode : "pat";
  return {
    authMode,
    baseUrl: normalizeBaseUrl(p.baseUrl ?? DEFAULT_CONNECTION_CONFIG.baseUrl),
    oauthClientId: String(p.oauthClientId ?? DEFAULT_CONNECTION_CONFIG.oauthClientId).trim(),
    desktopBaseUrl: normalizeBaseUrl(p.desktopBaseUrl ?? DEFAULT_CONNECTION_CONFIG.desktopBaseUrl),
    patToken: String(s.patToken ?? "").trim(),
    oauthAccessToken: String(s.oauthAccessToken ?? "").trim(),
    oauthRefreshToken: String(s.oauthRefreshToken ?? "").trim(),
    oauthExpiresAt: Number(s.oauthExpiresAt || 0),
    desktopToken: String(s.desktopToken ?? "").trim(),
  };
}

export async function saveConnectionConfig(patch, backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const current = await loadConnectionConfig(backendOverride);
  const next = {
    ...current,
    ...(patch || {}),
  };

  // 非敏感连接偏好写入 sync（绝不包含任何 token）
  const safePrefs = {
    authMode: next.authMode === "pkce" || next.authMode === "desktop" ? next.authMode : "pat",
    baseUrl: normalizeBaseUrl(next.baseUrl),
    oauthClientId: String(next.oauthClientId || DEFAULT_CONNECTION_CONFIG.oauthClientId).trim(),
    desktopBaseUrl: normalizeBaseUrl(next.desktopBaseUrl),
  };

  // 敏感令牌严格仅写入 storage.local
  const localSecrets = {
    patToken: String(next.patToken || "").trim(),
    oauthAccessToken: String(next.oauthAccessToken || "").trim(),
    oauthRefreshToken: String(next.oauthRefreshToken || "").trim(),
    oauthExpiresAt: Number(next.oauthExpiresAt || 0),
    desktopToken: String(next.desktopToken || "").trim(),
  };

  await Promise.all([
    writePrefs(backend, STORAGE_KEYS.CONNECTION_PREFS, safePrefs),
    backend.local.set({ [STORAGE_KEYS.CONNECTION_SECRETS]: localSecrets }),
  ]);

  return { ...safePrefs, ...localSecrets };
}

export function resolveActiveConnection(config) {
  if (!config) return { configured: false, baseUrl: "", token: "", mode: "pat" };
  if (config.authMode === "desktop") {
    const baseUrl = normalizeBaseUrl(config.desktopBaseUrl);
    const token = String(config.desktopToken || "").trim();
    return { configured: Boolean(baseUrl && token), baseUrl, token, mode: "desktop" };
  }
  if (config.authMode === "pkce") {
    const baseUrl = normalizeBaseUrl(config.baseUrl);
    const token = String(config.oauthAccessToken || "").trim();
    return { configured: Boolean(baseUrl && token), baseUrl, token, mode: "pkce" };
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const token = String(config.patToken || "").trim();
  return { configured: Boolean(baseUrl && token), baseUrl, token, mode: "pat" };
}

export async function loadAiConfig(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const [prefs, localKeyData] = await Promise.all([
    readPrefs(backend, STORAGE_KEYS.AI_PREFS),
    backend.local.get([STORAGE_KEYS.BYOK_API_KEY]),
  ]);
  const p = prefs && typeof prefs === "object" ? prefs : {};
  const byokPrefs = p.byok && typeof p.byok === "object" ? p.byok : {};
  const localApiKey =
    typeof localKeyData?.[STORAGE_KEYS.BYOK_API_KEY] === "string"
      ? localKeyData[STORAGE_KEYS.BYOK_API_KEY].trim()
      : "";

  return {
    engine: p.engine === "byok" ? "byok" : "cloud",
    byok: {
      preset: String(byokPrefs.preset || DEFAULT_AI_CONFIG.byok.preset),
      baseUrl: normalizeBaseUrl(byokPrefs.baseUrl ?? DEFAULT_AI_CONFIG.byok.baseUrl),
      model: String(byokPrefs.model ?? DEFAULT_AI_CONFIG.byok.model).trim(),
      customPrompt: String(byokPrefs.customPrompt ?? "").trim(),
      // 仅从 storage.local 读取，永不信任或读取 sync 中的 apiKey
      apiKey: localApiKey,
    },
  };
}

export async function saveAiConfig(patch, backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const current = await loadAiConfig(backendOverride);
  const nextEngine = (patch?.engine ?? current.engine) === "byok" ? "byok" : "cloud";
  const patchByok = patch?.byok && typeof patch.byok === "object" ? patch.byok : {};

  // 严格剥离 apiKey，禁止写入 storage.sync
  const safeAiPrefs = {
    engine: nextEngine,
    byok: {
      preset: String(patchByok.preset ?? current.byok.preset),
      baseUrl: normalizeBaseUrl(patchByok.baseUrl ?? current.byok.baseUrl),
      model: String(patchByok.model ?? current.byok.model).trim(),
      customPrompt: String(patchByok.customPrompt ?? current.byok.customPrompt).trim(),
    },
  };

  const nextApiKey =
    patchByok.apiKey !== undefined ? String(patchByok.apiKey || "").trim() : current.byok.apiKey;

  await writePrefs(backend, STORAGE_KEYS.AI_PREFS, safeAiPrefs);
  if (nextApiKey) {
    await backend.local.set({ [STORAGE_KEYS.BYOK_API_KEY]: nextApiKey });
  } else {
    await backend.local.remove([STORAGE_KEYS.BYOK_API_KEY]);
  }

  return {
    engine: safeAiPrefs.engine,
    byok: {
      ...safeAiPrefs.byok,
      apiKey: nextApiKey,
    },
  };
}

export async function clearByokApiKey(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  await backend.local.remove([STORAGE_KEYS.BYOK_API_KEY]);
}

export async function loadWorkspaceMemory(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const raw = await readPrefs(backend, STORAGE_KEYS.WORKSPACE_MEMORY);
  const m = raw && typeof raw === "object" ? raw : {};
  return {
    lastSpaceId: Number.isInteger(m.lastSpaceId) && m.lastSpaceId > 0 ? m.lastSpaceId : null,
    lastCatalogId: Number.isInteger(m.lastCatalogId) && m.lastCatalogId > 0 ? m.lastCatalogId : null,
    lastCatalogName: typeof m.lastCatalogName === "string" ? m.lastCatalogName : "",
    theme: m.theme === "light" || m.theme === "dark" ? m.theme : "auto",
    autoDedup: m.autoDedup !== false,
  };
}

export async function saveWorkspaceMemory(patch, backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const current = await loadWorkspaceMemory(backendOverride);
  const next = {
    ...current,
    ...(patch || {}),
  };
  await writePrefs(backend, STORAGE_KEYS.WORKSPACE_MEMORY, next);
  return next;
}

export async function savePendingClip(clip, backendOverride) {
  const backend = getStorageBackend(backendOverride);
  await backend.local.set({
    [STORAGE_KEYS.PENDING_CLIP]: {
      ...clip,
      capturedAt: clip?.capturedAt ?? Date.now(),
    },
  });
}

export async function loadPendingClip(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  const res = await backend.local.get([STORAGE_KEYS.PENDING_CLIP]);
  return res?.[STORAGE_KEYS.PENDING_CLIP] ?? null;
}

export async function clearPendingClip(backendOverride) {
  const backend = getStorageBackend(backendOverride);
  await backend.local.remove([STORAGE_KEYS.PENDING_CLIP]);
}

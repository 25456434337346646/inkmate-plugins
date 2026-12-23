// 同砚 Obsidian 插件配置模型与设置面板（零外部依赖，支持 PAT、OAuth2 PKCE 与桌面端桥接）。

import { INKMATE_OBSIDIAN_REDIRECT_URI } from "./connection.js";
import type {
  ObsidianApp,
  ObsidianModuleApi,
  ObsidianPluginBase,
  ObsidianPluginSettingTabBase,
} from "./obsidian-types.js";
import type { CardSyncRecord, ConnectionMode, InkmateCatalogNode, InkmateSpace } from "./types.js";

export interface InkmatePluginSettings {
  connectionMode: ConnectionMode;
  baseUrl: string;
  patToken: string;
  oauthClientId: string;
  oauthAccessToken: string;
  oauthRefreshToken: string;
  oauthScope: string;
  desktopBridgePath: string;
  syncFolder: string;
  selectedSpaceIds: number[];
  pushNewLocalCards: boolean;
  defaultQuestionCatalogId: number | null;
  inlineAutoExpand: boolean;
  syncState: Record<string, CardSyncRecord>;
}

export const DEFAULT_SETTINGS: InkmatePluginSettings = {
  connectionMode: "auto",
  baseUrl: "https://inkmate.work",
  patToken: "",
  oauthClientId: "",
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthScope: "",
  desktopBridgePath: "",
  syncFolder: "Inkmate/Knowledge",
  selectedSpaceIds: [],
  pushNewLocalCards: false,
  defaultQuestionCatalogId: null,
  inlineAutoExpand: false,
  syncState: {},
};

const VALID_MODES = new Set<ConnectionMode>(["auto", "pat", "oauth", "desktop-bridge"]);

export function normalizeSettings(raw: unknown): InkmatePluginSettings {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const modeRaw = typeof input.connectionMode === "string" ? (input.connectionMode as ConnectionMode) : "auto";
  const connectionMode: ConnectionMode = VALID_MODES.has(modeRaw) ? modeRaw : "auto";

  const selectedSpaceIds = Array.isArray(input.selectedSpaceIds)
    ? input.selectedSpaceIds
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    : [];

  const defaultCatalogRaw = input.defaultQuestionCatalogId;
  const defaultCatalogNum =
    defaultCatalogRaw === null || defaultCatalogRaw === undefined || defaultCatalogRaw === ""
      ? null
      : Number(defaultCatalogRaw);
  const defaultQuestionCatalogId =
    defaultCatalogNum !== null && Number.isInteger(defaultCatalogNum) && defaultCatalogNum > 0
      ? defaultCatalogNum
      : null;

  const syncState: Record<string, CardSyncRecord> = {};
  if (input.syncState && typeof input.syncState === "object") {
    for (const [k, v] of Object.entries(input.syncState as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as Partial<CardSyncRecord>;
      if (typeof rec.cardId === "number" && typeof rec.filePath === "string") {
        syncState[k] = {
          cardId: rec.cardId,
          spaceId: typeof rec.spaceId === "number" ? rec.spaceId : null,
          filePath: rec.filePath,
          lastSyncedRevision: typeof rec.lastSyncedRevision === "number" ? rec.lastSyncedRevision : 0,
          lastSyncedHash: typeof rec.lastSyncedHash === "string" ? rec.lastSyncedHash : "",
          lastSyncedAt: typeof rec.lastSyncedAt === "string" ? rec.lastSyncedAt : "",
        };
      }
    }
  }

  return {
    connectionMode,
    baseUrl:
      typeof input.baseUrl === "string" && input.baseUrl.trim()
        ? input.baseUrl.trim().replace(/\/+$/, "")
        : DEFAULT_SETTINGS.baseUrl,
    patToken: typeof input.patToken === "string" ? input.patToken.trim() : "",
    oauthClientId: typeof input.oauthClientId === "string" ? input.oauthClientId.trim() : "",
    oauthAccessToken: typeof input.oauthAccessToken === "string" ? input.oauthAccessToken.trim() : "",
    oauthRefreshToken: typeof input.oauthRefreshToken === "string" ? input.oauthRefreshToken.trim() : "",
    oauthScope: typeof input.oauthScope === "string" ? input.oauthScope.trim() : "",
    desktopBridgePath: typeof input.desktopBridgePath === "string" ? input.desktopBridgePath.trim() : "",
    syncFolder:
      typeof input.syncFolder === "string" && input.syncFolder.trim()
        ? input.syncFolder.trim().replace(/^\/+|\/+$/g, "")
        : DEFAULT_SETTINGS.syncFolder,
    selectedSpaceIds: [...new Set(selectedSpaceIds)],
    pushNewLocalCards: Boolean(input.pushNewLocalCards),
    defaultQuestionCatalogId,
    inlineAutoExpand: Boolean(input.inlineAutoExpand),
    syncState,
  };
}

export interface InkmateSettingsHost extends ObsidianPluginBase {
  settings: InkmatePluginSettings;
  saveSettings(): Promise<void>;
  testConnection(): Promise<{ ok: boolean; summary: string }>;
  detectDesktopBridgeStatus(): string;
  startOAuthLogin(): Promise<void>;
  clearOAuthTokens(): Promise<void>;
  fetchAvailableSpaces(): Promise<InkmateSpace[]>;
  fetchQuestionCatalogs(): Promise<InkmateCatalogNode[]>;
  syncKnowledgeNow(mode?: "bidirectional" | "pull-only"): Promise<void>;
}

function flattenCatalogNodes(nodes: readonly InkmateCatalogNode[], prefix = ""): Array<{ id: number; label: string }> {
  const result: Array<{ id: number; label: string }> = [];
  for (const node of nodes) {
    const label = prefix ? `${prefix} / ${node.name}` : node.name;
    result.push({ id: node.id, label });
    if (node.children && node.children.length > 0) {
      result.push(...flattenCatalogNodes(node.children, label));
    }
  }
  return result;
}

/**
 * 构造同砚 Obsidian 设置面板类（注入 Obsidian API，避免对 `obsidian` npm 包的编译期依赖）。
 */
export function createInkmateSettingTabClass(obsidian: ObsidianModuleApi): new (
  app: ObsidianApp,
  plugin: InkmateSettingsHost,
) => ObsidianPluginSettingTabBase {
  return class InkmateSettingTab extends obsidian.PluginSettingTab {
    private readonly host: InkmateSettingsHost;
    private cachedSpaces: InkmateSpace[] = [];
    private statusMessage = "点击「测试连接」验证当前配置，或使用桌面端自动桥接直连。";
    private statusState: "idle" | "connected" | "error" = "idle";

    constructor(app: ObsidianApp, plugin: InkmateSettingsHost) {
      super(app, plugin);
      this.host = plugin;
    }

    override display(): void {
      const { containerEl } = this;
      const doc = containerEl.ownerDocument;
      containerEl.innerHTML = "";

      const titleEl = doc.createElement("h2");
      titleEl.textContent = "同砚（Inkmate）插件设置";
      containerEl.appendChild(titleEl);

      const statusBox = doc.createElement("div");
      statusBox.className = "inkmate-settings-status";
      if (this.statusState === "connected") statusBox.classList.add("is-connected");
      if (this.statusState === "error") statusBox.classList.add("is-error");
      statusBox.textContent = this.statusMessage;
      containerEl.appendChild(statusBox);

      const updateStatus = (text: string, state: "idle" | "connected" | "error") => {
        this.statusMessage = text;
        this.statusState = state;
        statusBox.textContent = text;
        statusBox.classList.remove("is-connected", "is-error");
        if (state === "connected") statusBox.classList.add("is-connected");
        if (state === "error") statusBox.classList.add("is-error");
      };

      // ---------------- 连接配置 ----------------
      const connHeading = doc.createElement("h3");
      connHeading.className = "inkmate-settings-section-title";
      connHeading.textContent = "一、连接配置（PAT / OAuth2 PKCE / 桌面端桥接）";
      containerEl.appendChild(connHeading);

      new obsidian.Setting(containerEl)
        .setName("连接方式")
        .setDesc("自动模式将优先探测本机同砚 Electron 桌面端 local-bridge.json，其次使用 OAuth2 或个人访问令牌。")
        .addDropdown((dropdown) => {
          dropdown
            .addOption("auto", "自动（优先桌面端桥接）")
            .addOption("desktop-bridge", "仅桌面端本机直连（local-bridge.json）")
            .addOption("pat", "网页 / 自部署个人访问令牌（tku_）")
            .addOption("oauth", "OAuth2 PKCE 浏览器授权")
            .setValue(this.host.settings.connectionMode)
            .onChange(async (value) => {
              this.host.settings.connectionMode = value as ConnectionMode;
              await this.host.saveSettings();
              this.display();
            });
        })
        .addButton((btn) => {
          btn
            .setButtonText("测试连接")
            .setCta()
            .onClick(async () => {
              updateStatus("正在检测同砚连接...", "idle");
              const res = await this.host.testConnection();
              updateStatus(res.summary, res.ok ? "connected" : "error");
              new obsidian.Notice(res.summary);
            });
        });

      new obsidian.Setting(containerEl)
        .setName("同砚服务地址（Base URL）")
        .setDesc("填写同砚官网（https://inkmate.work）或你的自部署服务地址。")
        .addText((text) => {
          text
            .setPlaceholder("https://inkmate.work")
            .setValue(this.host.settings.baseUrl)
            .onChange(async (value) => {
              this.host.settings.baseUrl = value.trim().replace(/\/+$/, "");
              await this.host.saveSettings();
            });
        });

      new obsidian.Setting(containerEl)
        .setName("个人访问令牌（PAT，tku_ 前缀）")
        .setDesc("在同砚个人中心 → API 令牌中生成，建议勾选 spaces:read / catalogs:read / questions:* / knowledge:*。")
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("tku_xxxxxxxxxxxxxxxx")
            .setValue(this.host.settings.patToken)
            .onChange(async (value) => {
              this.host.settings.patToken = value.trim();
              await this.host.saveSettings();
            });
        });

      new obsidian.Setting(containerEl)
        .setName("OAuth2 PKCE 公开客户端 ID")
        .setDesc(`用于浏览器一键授权登录；请在同砚后台登记回调地址 ${INKMATE_OBSIDIAN_REDIRECT_URI}。`)
        .addText((text) => {
          text
            .setPlaceholder("qbk_xxxxxxxxxxxx")
            .setValue(this.host.settings.oauthClientId)
            .onChange(async (value) => {
              this.host.settings.oauthClientId = value.trim();
              await this.host.saveSettings();
            });
        })
        .addButton((btn) => {
          btn.setButtonText("浏览器 OAuth2 登录").onClick(async () => {
            try {
              await this.host.startOAuthLogin();
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              updateStatus(msg, "error");
              new obsidian.Notice(msg);
            }
          });
        })
        .addButton((btn) => {
          btn.setButtonText("清除 OAuth 令牌").onClick(async () => {
            await this.host.clearOAuthTokens();
            updateStatus("已清除本地保存的 OAuth2 令牌。", "idle");
            new obsidian.Notice("已清除 OAuth2 令牌");
            this.display();
          });
        });

      new obsidian.Setting(containerEl)
        .setName("桌面端 local-bridge.json 路径（可选）")
        .setDesc("留空时自动扫描默认同砚桌面端数据目录与 TIKU_DATA_DIR 环境变量。")
        .addText((text) => {
          text
            .setPlaceholder("留空自动探测")
            .setValue(this.host.settings.desktopBridgePath)
            .onChange(async (value) => {
              this.host.settings.desktopBridgePath = value.trim();
              await this.host.saveSettings();
            });
        })
        .addButton((btn) => {
          btn.setButtonText("探测桌面端").onClick(() => {
            const msg = this.host.detectDesktopBridgeStatus();
            const ok = msg.includes("已发现");
            updateStatus(msg, ok ? "connected" : "error");
            new obsidian.Notice(msg);
          });
        });

      // ---------------- 知识卡片双向同步 ----------------
      const syncHeading = doc.createElement("h3");
      syncHeading.className = "inkmate-settings-section-title";
      syncHeading.textContent = "二、知识卡片 [[双链]] 双向同步";
      containerEl.appendChild(syncHeading);

      new obsidian.Setting(containerEl)
        .setName("知识卡片同步目录")
        .setDesc("同步结构为 <同步目录>/<空间名>/<卡片标题>.md；发生冲突时自动生成 .conflict-<时间戳>.md 副本保护本地内容。")
        .addText((text) => {
          text
            .setPlaceholder("Inkmate/Knowledge")
            .setValue(this.host.settings.syncFolder)
            .onChange(async (value) => {
              this.host.settings.syncFolder = value.trim().replace(/^\/+|\/+$/g, "") || "Inkmate/Knowledge";
              await this.host.saveSettings();
            });
        });

      new obsidian.Setting(containerEl)
        .setName("同步空间筛选")
        .setDesc("未勾选任何空间时默认同步当前账号可见的全部空间；可点击刷新拉取最新空间列表。")
        .addButton((btn) => {
          btn.setButtonText("刷新空间列表").onClick(async () => {
            try {
              this.cachedSpaces = await this.host.fetchAvailableSpaces();
              new obsidian.Notice(`已拉取 ${this.cachedSpaces.length} 个可用空间`);
              this.display();
            } catch (error) {
              new obsidian.Notice(`拉取空间失败：${error instanceof Error ? error.message : String(error)}`);
            }
          });
        })
        .addButton((btn) => {
          btn
            .setButtonText("立即双向同步")
            .setCta()
            .onClick(async () => {
              await this.host.syncKnowledgeNow("bidirectional");
            });
        });

      if (this.cachedSpaces.length > 0) {
        const listEl = doc.createElement("div");
        listEl.className = "inkmate-space-list";
        for (const space of this.cachedSpaces) {
          const row = doc.createElement("div");
          row.className = "inkmate-space-row";

          const label = doc.createElement("label");
          const checkbox = doc.createElement("input");
          checkbox.type = "checkbox";
          checkbox.checked = this.host.settings.selectedSpaceIds.includes(space.id);
          checkbox.addEventListener("change", async () => {
            const set = new Set(this.host.settings.selectedSpaceIds);
            if (checkbox.checked) set.add(space.id);
            else set.delete(space.id);
            this.host.settings.selectedSpaceIds = [...set];
            await this.host.saveSettings();
          });

          const textSpan = doc.createElement("span");
          textSpan.textContent = space.name;
          label.appendChild(checkbox);
          label.appendChild(textSpan);

          const meta = doc.createElement("span");
          meta.className = "inkmate-space-meta";
          meta.textContent = `#${space.id}${space.readonly ? " · 只读" : ""}${space.is_public ? " · 公开" : ""}`;

          row.appendChild(label);
          row.appendChild(meta);
          listEl.appendChild(row);
        }
        containerEl.appendChild(listEl);
      }

      new obsidian.Setting(containerEl)
        .setName("双向同步时自动推送目录内新建笔记")
        .setDesc("开启后，同步目录中尚未包含 inkmate_id 的新笔记会自动推送创建为同砚知识卡片（始终忽略 .conflict 副本）。")
        .addToggle((toggle) => {
          toggle.setValue(this.host.settings.pushNewLocalCards).onChange(async (value) => {
            this.host.settings.pushNewLocalCards = value;
            await this.host.saveSettings();
          });
        });

      // ---------------- 题目引用与推题入库 ----------------
      const qHeading = doc.createElement("h3");
      qHeading.className = "inkmate-settings-section-title";
      qHeading.textContent = "三、题目嵌入与 Markdown 推题入库";
      containerEl.appendChild(qHeading);

      new obsidian.Setting(containerEl)
        .setName("默认推题目标目录 ID（catalog_id）")
        .setDesc("当笔记 Frontmatter 未填写 catalog_id 时使用此默认目录 ID；也可点击右侧按钮查询可用目录 ID。")
        .addText((text) => {
          text
            .setPlaceholder("例如：12")
            .setValue(
              this.host.settings.defaultQuestionCatalogId !== null
                ? String(this.host.settings.defaultQuestionCatalogId)
                : "",
            )
            .onChange(async (value) => {
              const num = Number(value.trim());
              this.host.settings.defaultQuestionCatalogId =
                Number.isInteger(num) && num > 0 ? num : null;
              await this.host.saveSettings();
            });
        })
        .addButton((btn) => {
          btn.setButtonText("查询目录 ID").onClick(async () => {
            try {
              const tree = await this.host.fetchQuestionCatalogs();
              const flat = flattenCatalogNodes(tree).slice(0, 12);
              if (flat.length === 0) {
                new obsidian.Notice("未查询到可用的题库目录");
                return;
              }
              const preview = flat.map((item) => `#${item.id} ${item.label}`).join(" | ");
              updateStatus(`可用题库目录：${preview}`, "connected");
              new obsidian.Notice(`已获取 ${flat.length} 个目录，请在页面顶部状态栏查看 ID`);
            } catch (error) {
              new obsidian.Notice(`查询目录失败：${error instanceof Error ? error.message : String(error)}`);
            }
          });
        });

      new obsidian.Setting(containerEl)
        .setName("行内 [[tiku:ID]] 自动展开为题目卡片")
        .setDesc("关闭时渲染为紧凑的「同砚题 #ID」点击展开标签；开启时自动拉取并直接展开完整题卡。")
        .addToggle((toggle) => {
          toggle.setValue(this.host.settings.inlineAutoExpand).onChange(async (value) => {
            this.host.settings.inlineAutoExpand = value;
            await this.host.saveSettings();
          });
        });
    }
  };
}

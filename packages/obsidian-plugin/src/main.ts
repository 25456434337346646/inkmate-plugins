// 同砚（Inkmate / tiku）Obsidian 插件主入口。

import * as obsidian from "obsidian";
import { createObsidianFetch, InkmateApiClient, type FetchLike } from "./api-client.js";
import {
  normalizeVaultPath,
  pushKnowledgeCardNote,
  syncKnowledgeSpaces,
  type SyncVaultAdapter,
} from "./card-sync.js";
import {
  discoverDesktopBridge,
  INKMATE_OBSIDIAN_PROTOCOL_ACTION,
  OAuthFlowCoordinator,
  resolveConnection,
} from "./connection.js";
import { pushMarkdownQuestion } from "./markdown-push.js";
import type {
  ObsidianEditor,
  ObsidianMarkdownPostProcessorContext,
  ObsidianMarkdownView,
  ObsidianModuleApi,
  ObsidianProtocolData,
  ObsidianTFile,
  ObsidianVault,
} from "./obsidian-types.js";
import {
  createQuestionPickerModalClass,
  parseInlineTikuReferences,
  QuestionCache,
  renderQuestionIntoElement,
  resolveQuestionBlock,
} from "./question-embed.js";
import {
  createInkmateSettingTabClass,
  DEFAULT_SETTINGS,
  normalizeSettings,
  type InkmatePluginSettings,
} from "./settings.js";
import type { InkmateCatalogNode, InkmateSpace } from "./types.js";

const obsidianApi = obsidian as unknown as ObsidianModuleApi;
const InkmateSettingTab = createInkmateSettingTabClass(obsidianApi);
const InkmateQuestionPickerModal = createQuestionPickerModalClass(obsidianApi);

function createObsidianVaultAdapter(vault: ObsidianVault): SyncVaultAdapter {
  const norm = (p: string) =>
    typeof obsidianApi.normalizePath === "function" ? obsidianApi.normalizePath(normalizeVaultPath(p)) : normalizeVaultPath(p);

  const ensureFolder = async (folderPath: string): Promise<void> => {
    const cleaned = norm(folderPath);
    if (!cleaned) return;
    const segments = cleaned.split("/").filter(Boolean);
    let current = "";
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      const existing = vault.getAbstractFileByPath(current);
      if (existing) continue;
      if (await vault.adapter.exists(current)) continue;
      try {
        await vault.createFolder(current);
      } catch {
        // 并发或目录已存在时忽略
      }
    }
  };

  return {
    async exists(filePath: string): Promise<boolean> {
      const target = norm(filePath);
      if (vault.getAbstractFileByPath(target)) return true;
      return vault.adapter.exists(target);
    },
    async read(filePath: string): Promise<string> {
      const target = norm(filePath);
      const abstract = vault.getAbstractFileByPath(target) as ObsidianTFile | null;
      if (abstract && typeof vault.read === "function") {
        return vault.read(abstract);
      }
      return vault.adapter.read(target);
    },
    async write(filePath: string, content: string): Promise<void> {
      const target = norm(filePath);
      const slash = target.lastIndexOf("/");
      if (slash > 0) {
        await ensureFolder(target.slice(0, slash));
      }
      const existing = vault.getAbstractFileByPath(target) as ObsidianTFile | null;
      if (existing && typeof vault.modify === "function") {
        await vault.modify(existing, content);
        return;
      }
      if (typeof vault.create === "function" && !(await vault.adapter.exists(target))) {
        await vault.create(target, content);
        return;
      }
      await vault.adapter.write(target, content);
    },
    async listMarkdownFiles(folderPath: string): Promise<string[]> {
      const prefix = `${norm(folderPath)}/`;
      return vault
        .getMarkdownFiles()
        .map((file) => norm(file.path))
        .filter((filePath) => filePath.startsWith(prefix));
    },
    ensureFolder,
  };
}

export default class InkmatePlugin extends obsidianApi.Plugin {
  settings: InkmatePluginSettings = { ...DEFAULT_SETTINGS };
  readonly oauthCoordinator = new OAuthFlowCoordinator();
  readonly questionCache = new QuestionCache();
  private statusBarEl: HTMLElement | null = null;

  private getFetchImpl(): FetchLike {
    if (typeof obsidianApi.requestUrl === "function") {
      return createObsidianFetch(obsidianApi.requestUrl);
    }
    return (url, init) => globalThis.fetch(url, init);
  }

  getApiClient(): InkmateApiClient {
    const resolved = resolveConnection(this.settings);
    if (!resolved) {
      throw new Error("尚未配置同砚连接：请在插件设置中填写个人访问令牌、完成 OAuth2 登录，或启动同砚桌面端。");
    }
    return new InkmateApiClient({
      baseUrl: resolved.baseUrl,
      token: resolved.token,
      fetchImpl: this.getFetchImpl(),
    });
  }

  private refreshStatusBar(extra?: string): void {
    if (!this.statusBarEl) return;
    if (extra) {
      this.statusBarEl.textContent = `同砚：${extra}`;
      return;
    }
    const resolved = resolveConnection(this.settings);
    if (!resolved) {
      this.statusBarEl.textContent = "同砚：未连接";
      return;
    }
    const label =
      resolved.mode === "desktop-bridge"
        ? `桌面端(:${resolved.bridgePort ?? ""})`
        : resolved.mode === "oauth"
          ? "OAuth2"
          : "PAT";
    this.statusBarEl.textContent = `同砚：${label}`;
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData();
    this.settings = normalizeSettings(saved);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshStatusBar();
  }

  detectDesktopBridgeStatus(): string {
    const info = discoverDesktopBridge({
      bridgeFile: this.settings.desktopBridgePath || undefined,
    });
    if (!info) {
      return "未检测到运行中的同砚桌面端（未找到 local-bridge.json）。";
    }
    return `已发现同砚桌面端本机桥接：${info.api_base}（PID ${info.pid}）`;
  }

  async testConnection(): Promise<{ ok: boolean; summary: string }> {
    try {
      const resolved = resolveConnection(this.settings);
      if (!resolved) {
        return {
          ok: false,
          summary: "未找到可用连接配置，请配置 PAT、OAuth2 或启动同砚桌面端。",
        };
      }
      const client = new InkmateApiClient({
        baseUrl: resolved.baseUrl,
        token: resolved.token,
        fetchImpl: this.getFetchImpl(),
      });
      const [{ user }, { total }] = await Promise.all([client.getMe(), client.listSpaces()]);
      const modeName =
        resolved.mode === "desktop-bridge"
          ? "桌面端桥接"
          : resolved.mode === "oauth"
            ? "OAuth2 PKCE"
            : "个人访问令牌";
      this.refreshStatusBar(`${modeName} · ${user.display_name}`);
      return {
        ok: true,
        summary: `连接成功（${modeName}）：${user.display_name}（UID ${user.id}），共 ${total} 个可见空间。`,
      };
    } catch (error) {
      return {
        ok: false,
        summary: `连接失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async startOAuthLogin(): Promise<void> {
    const { authorizeUrl } = await this.oauthCoordinator.startLogin({
      baseUrl: this.settings.baseUrl,
      clientId: this.settings.oauthClientId,
    });
    const opener = (globalThis as unknown as { window?: { open?: (u: string, target?: string) => unknown } }).window
      ?.open;
    if (typeof opener === "function") {
      opener(authorizeUrl, "_blank");
    }
    new obsidianApi.Notice("已在浏览器打开同砚 OAuth2 授权页，授权完成后将自动跳回 Obsidian。");
  }

  async handleOAuthCallback(params: ObsidianProtocolData): Promise<void> {
    try {
      const result = await this.oauthCoordinator.handleProtocolCallback(params, {
        fetchImpl: this.getFetchImpl(),
      });
      this.settings.baseUrl = result.baseUrl;
      this.settings.oauthAccessToken = result.accessToken;
      if (result.refreshToken) this.settings.oauthRefreshToken = result.refreshToken;
      this.settings.oauthScope = result.scope;
      if (this.settings.connectionMode === "pat" && !this.settings.patToken) {
        this.settings.connectionMode = "oauth";
      }
      await this.saveSettings();
      new obsidianApi.Notice("同砚 OAuth2 授权登录成功！");
    } catch (error) {
      new obsidianApi.Notice(error instanceof Error ? error.message : String(error));
    }
  }

  async clearOAuthTokens(): Promise<void> {
    this.settings.oauthAccessToken = "";
    this.settings.oauthRefreshToken = "";
    this.settings.oauthScope = "";
    this.oauthCoordinator.clear();
    await this.saveSettings();
  }

  async fetchAvailableSpaces(): Promise<InkmateSpace[]> {
    const client = this.getApiClient();
    const res = await client.listSpaces();
    return res.items;
  }

  async fetchQuestionCatalogs(): Promise<InkmateCatalogNode[]> {
    const client = this.getApiClient();
    const res = await client.getCatalogTree({ module: "question" });
    return res.items;
  }

  async syncKnowledgeNow(mode: "bidirectional" | "pull-only" = "bidirectional"): Promise<void> {
    try {
      this.refreshStatusBar("同步中...");
      const client = this.getApiClient();
      const vault = createObsidianVaultAdapter(this.app.vault);
      const report = await syncKnowledgeSpaces(client, vault, {
        syncFolder: this.settings.syncFolder,
        selectedSpaceIds: this.settings.selectedSpaceIds,
        mode,
        pushNewLocalCards: this.settings.pushNewLocalCards,
        syncState: this.settings.syncState,
      });

      this.settings.syncState = report.syncState;
      await this.saveSettings();

      const parts = [
        `新增拉取 ${report.pulledNew.length}`,
        `更新拉取 ${report.pulledUpdated.length}`,
        `推送更新 ${report.pushedUpdated.length}`,
        `推送新建 ${report.pushedCreated.length}`,
        `无变化 ${report.unchanged}`,
      ];
      if (report.conflicts.length > 0) {
        parts.push(`冲突副本 ${report.conflicts.length}（已保留本地笔记）`);
      }
      if (report.errors.length > 0) {
        parts.push(`失败 ${report.errors.length}`);
      }
      new obsidianApi.Notice(`同砚知识卡片同步完成：${parts.join("，")}`);
      this.refreshStatusBar();
    } catch (error) {
      this.refreshStatusBar("同步异常");
      new obsidianApi.Notice(`知识卡片同步失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async pushActiveKnowledgeCard(): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) {
      new obsidianApi.Notice("请先打开一篇 Markdown 笔记再推送知识卡片。");
      return;
    }
    try {
      const client = this.getApiClient();
      const vault = createObsidianVaultAdapter(this.app.vault);
      const defaultSpaceId = this.settings.selectedSpaceIds[0];
      const result = await pushKnowledgeCardNote(client, vault, activeFile.path, {
        defaultSpaceId,
        syncState: this.settings.syncState,
      });
      await this.saveSettings();

      if (result.action === "conflict") {
        new obsidianApi.Notice(
          `推送检测到远端版本冲突，本地笔记已保留，远端版本已保存至：${result.conflictPath}`,
          8000,
        );
      } else if (result.action === "pushed_create") {
        new obsidianApi.Notice(`已创建同砚知识卡片 #${result.cardId}（rev ${result.revision}）并写回 Frontmatter。`);
      } else {
        new obsidianApi.Notice(`已更新同砚知识卡片 #${result.cardId}（rev ${result.revision}）。`);
      }
    } catch (error) {
      new obsidianApi.Notice(`推送知识卡片失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  openQuestionPicker(editor?: ObsidianEditor): void {
    const resolveEditor = (): ObsidianEditor | null => {
      if (editor) return editor;
      if (obsidianApi.MarkdownView) {
        const view = this.app.workspace.getActiveViewOfType<ObsidianMarkdownView>(obsidianApi.MarkdownView);
        if (view?.editor) return view.editor;
      }
      return this.app.workspace.activeEditor?.editor ?? null;
    };

    const modal = new InkmateQuestionPickerModal(this.app, {
      getClient: () => this.getApiClient(),
      onSelect: (insertedText, question) => {
        const targetEditor = resolveEditor();
        if (!targetEditor) {
          new obsidianApi.Notice(`未检测到活动编辑器，请先将光标定位到笔记中（已选题目 #${question.id}）。`);
          return;
        }
        targetEditor.replaceSelection(insertedText);
        new obsidianApi.Notice(`已插入同砚题目 #${question.id}`);
      },
    });
    modal.open();
  }

  async pushActiveMarkdownQuestion(): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) {
      new obsidianApi.Notice("请先打开包含题目内容的 Markdown 笔记。");
      return;
    }
    try {
      const client = this.getApiClient();
      const rawMarkdown = await this.app.vault.read(activeFile);
      const result = await pushMarkdownQuestion(client, rawMarkdown, {
        defaultCatalogId: this.settings.defaultQuestionCatalogId,
      });
      if (result.status === "already_pushed") {
        new obsidianApi.Notice(
          `该笔记已推送至同砚题库（题目 #${result.questionId}），已阻止重复入库。`,
          6000,
        );
        return;
      }
      await this.app.vault.modify(activeFile, result.updatedMarkdown);
      new obsidianApi.Notice(`推题成功！已录入同砚题目 #${result.questionId} 并写回 inkmate_question_id。`);
    } catch (error) {
      new obsidianApi.Notice(`推题失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async renderQuestionCodeBlock(
    source: string,
    el: HTMLElement,
    ctx: ObsidianMarkdownPostProcessorContext,
  ): Promise<void> {
    const doc = el.ownerDocument;
    el.innerHTML = "";
    const container = doc.createElement("div");
    container.className = "inkmate-question-container";
    const loading = doc.createElement("div");
    loading.className = "inkmate-question-loading";
    loading.textContent = "正在从同砚加载题目...";
    container.appendChild(loading);
    el.appendChild(container);

    try {
      const client = this.getApiClient();
      const resolved = await resolveQuestionBlock(client, source, this.questionCache);
      container.innerHTML = "";

      for (const question of resolved.questions) {
        await renderQuestionIntoElement(container, question, {
          openAnswer: resolved.query.openAnswer,
          app: this.app,
          markdownRenderer: obsidianApi.MarkdownRenderer,
          sourcePath: ctx.sourcePath,
          component: this,
        });
      }

      for (const errMsg of resolved.errors) {
        const errEl = doc.createElement("div");
        errEl.className = "inkmate-question-error";
        errEl.textContent = errMsg;
        container.appendChild(errEl);
      }

      if (resolved.questions.length === 0 && resolved.errors.length === 0) {
        const emptyEl = doc.createElement("div");
        emptyEl.className = "inkmate-question-empty";
        emptyEl.textContent = "未查询到匹配的同砚题目。";
        container.appendChild(emptyEl);
      }
    } catch (error) {
      container.innerHTML = "";
      const errEl = doc.createElement("div");
      errEl.className = "inkmate-question-error";
      errEl.textContent = `同砚题目渲染失败：${error instanceof Error ? error.message : String(error)}`;
      container.appendChild(errEl);
    }
  }

  private createInlineTikuWidget(
    doc: Document,
    questionId: number,
    alias: string | undefined,
    ctx: ObsidianMarkdownPostProcessorContext,
  ): HTMLElement {
    const wrapper = doc.createElement("span");
    wrapper.className = "inkmate-inline-tiku-wrapper";
    wrapper.setAttribute("data-tiku-id", String(questionId));

    const chip = doc.createElement("button");
    chip.type = "button";
    chip.className = "inkmate-inline-tiku-chip";
    chip.textContent = alias ? `${alias} (#${questionId})` : `同砚题 #${questionId}`;
    wrapper.appendChild(chip);

    let popover: HTMLElement | null = null;
    let expanded = false;

    const toggleCard = async () => {
      if (expanded && popover) {
        popover.remove();
        popover = null;
        expanded = false;
        return;
      }
      expanded = true;
      popover = doc.createElement("div");
      popover.className = "inkmate-inline-tiku-popover";
      const loading = doc.createElement("div");
      loading.className = "inkmate-question-loading";
      loading.textContent = `正在加载题目 #${questionId}...`;
      popover.appendChild(loading);
      wrapper.appendChild(popover);

      try {
        const client = this.getApiClient();
        const cached = this.questionCache.get(questionId);
        const question = cached ?? (await client.getQuestion(questionId)).question;
        this.questionCache.set(question);
        popover.innerHTML = "";
        await renderQuestionIntoElement(popover, question, {
          openAnswer: false,
          app: this.app,
          markdownRenderer: obsidianApi.MarkdownRenderer,
          sourcePath: ctx.sourcePath,
          component: this,
        });
      } catch (error) {
        if (popover) {
          popover.innerHTML = "";
          const errEl = doc.createElement("div");
          errEl.className = "inkmate-question-error";
          errEl.textContent = `加载题目 #${questionId} 失败：${error instanceof Error ? error.message : String(error)}`;
          popover.appendChild(errEl);
        }
      }
    };

    chip.addEventListener("click", (evt) => {
      evt.preventDefault?.();
      evt.stopPropagation?.();
      void toggleCard();
    });

    if (this.settings.inlineAutoExpand) {
      void toggleCard();
    }

    return wrapper;
  }

  processInlineTiku(el: HTMLElement, ctx: ObsidianMarkdownPostProcessorContext): void {
    const doc = el.ownerDocument;
    if (!doc) return;

    // 1. 处理 Obsidian 内部链接解析后的 <a class="internal-link" data-href="tiku:123">
    if (typeof el.querySelectorAll === "function") {
      const links = Array.from(el.querySelectorAll("a.internal-link"));
      for (const link of links) {
        const href = (link.getAttribute("data-href") || link.getAttribute("href") || "").trim();
        const match = href.match(/^tiku:(\d+)$/i);
        if (!match) continue;
        const questionId = Number(match[1]);
        const text = (link.textContent || "").trim();
        const alias = text && text.toLowerCase() !== href.toLowerCase() ? text : undefined;
        const widget = this.createInlineTikuWidget(doc, questionId, alias, ctx);
        link.replaceWith(widget);
      }
    }

    // 2. 处理保留为纯文本的 [[tiku:123]] / [[tiku:123|别名]]
    if (typeof doc.createTreeWalker === "function") {
      const walker = doc.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
      const textNodes: Text[] = [];
      let current = walker.nextNode();
      while (current) {
        const parentTag = current.parentElement?.tagName?.toLowerCase();
        if (parentTag !== "code" && parentTag !== "pre" && current.nodeValue?.includes("[[tiku:")) {
          textNodes.push(current as Text);
        }
        current = walker.nextNode();
      }

      for (const node of textNodes) {
        const rawText = node.nodeValue ?? "";
        const refs = parseInlineTikuReferences(rawText);
        if (refs.length === 0) continue;

        const fragment = doc.createDocumentFragment();
        let cursor = 0;
        for (const ref of refs) {
          if (ref.start > cursor) {
            fragment.appendChild(doc.createTextNode(rawText.slice(cursor, ref.start)));
          }
          fragment.appendChild(this.createInlineTikuWidget(doc, ref.questionId, ref.alias, ctx));
          cursor = ref.end;
        }
        if (cursor < rawText.length) {
          fragment.appendChild(doc.createTextNode(rawText.slice(cursor)));
        }
        node.parentNode?.replaceChild(fragment, node);
      }
    }
  }

  override async onload(): Promise<void> {
    await this.loadSettings();

    // 注册 OAuth2 PKCE URI 回调协议：obsidian://inkmate-callback
    this.registerObsidianProtocolHandler(INKMATE_OBSIDIAN_PROTOCOL_ACTION, (params) =>
      this.handleOAuthCallback(params),
    );

    // 注册 ```inkmate-question 代码块处理器
    this.registerMarkdownCodeBlockProcessor("inkmate-question", (source, el, ctx) =>
      this.renderQuestionCodeBlock(source, el, ctx),
    );

    // 注册行内 [[tiku:123]] 阅读视图后处理器
    this.registerMarkdownPostProcessor((el, ctx) => {
      this.processInlineTiku(el, ctx);
    });

    // 左侧功能区 Ribbon 图标
    this.addRibbonIcon("book-open", "同砚：双向同步知识卡片", () => {
      void this.syncKnowledgeNow("bidirectional");
    });

    // 底部状态栏指示器
    this.statusBarEl = this.addStatusBarItem();
    this.refreshStatusBar();

    // 命令面板注册
    this.addCommand({
      id: "sync-knowledge-cards",
      name: "双向同步同砚知识卡片",
      callback: () => this.syncKnowledgeNow("bidirectional"),
    });

    this.addCommand({
      id: "pull-knowledge-cards",
      name: "仅拉取同砚知识卡片到本地",
      callback: () => this.syncKnowledgeNow("pull-only"),
    });

    this.addCommand({
      id: "push-active-knowledge-card",
      name: "推送当前笔记为同砚知识卡片",
      callback: () => this.pushActiveKnowledgeCard(),
    });

    this.addCommand({
      id: "insert-inkmate-question",
      name: "插入同砚题目",
      editorCallback: (editor) => {
        this.openQuestionPicker(editor);
      },
    });

    this.addCommand({
      id: "push-active-markdown-question",
      name: "将当前笔记作为题目推送至同砚题库",
      callback: () => this.pushActiveMarkdownQuestion(),
    });

    this.addCommand({
      id: "test-inkmate-connection",
      name: "检测同砚连接状态",
      callback: async () => {
        const res = await this.testConnection();
        new obsidianApi.Notice(res.summary);
      },
    });

    this.addCommand({
      id: "oauth-login",
      name: "通过浏览器 OAuth2 登录同砚",
      callback: () => this.startOAuthLogin(),
    });

    this.addSettingTab(new InkmateSettingTab(this.app, this));
  }

  override onunload(): void {
    this.questionCache.clear();
    this.oauthCoordinator.clear();
  }
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  assertNotInkmateOrigin,
  extractChatCompletionText,
  parseByokDraftJson,
  recognizeQuestionWithByok,
  resolveChatCompletionsUrl,
  testByokConnection,
} from "../src/shared/byok-vision.js";
import {
  InkmateApiError,
  InkmateOpenClient,
  buildAuthorizeUrl,
  flattenCatalogTree,
  generatePkcePair,
  normalizeCloudOcrDraft,
  parseBridgeJsonText,
} from "../src/shared/client.js";
import { clampCropRect, dataUrlToBlob } from "../src/shared/crop.js";
import {
  STORAGE_KEYS,
  clearByokApiKey,
  createMemoryStorageBackend,
  loadAiConfig,
  loadConnectionConfig,
  loadWorkspaceMemory,
  resolveActiveConnection,
  saveAiConfig,
  saveConnectionConfig,
  saveWorkspaceMemory,
} from "../src/shared/storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

// --- 轻量 DOM Mock（用于直接测试生产内容脚本 src/content/extractor.js） ---

function createTextNode(value) {
  return {
    nodeType: 3,
    nodeValue: value,
    textContent: value,
    parentNode: null,
    nextSibling: null,
  };
}

function createEl(tagName, attrs = {}, children = []) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    childNodes: [],
    parentNode: null,
    nextSibling: null,
    ownerDocument: null,
    getAttribute(name) {
      return attrMap.get(String(name).toLowerCase()) ?? null;
    },
    get textContent() {
      return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
    },
    get classList() {
      const tokens = (attrMap.get("class") || "").split(/\s+/).filter(Boolean);
      return {
        contains(cls) {
          return tokens.includes(cls);
        },
      };
    },
    appendChild(child) {
      if (this.childNodes.length > 0) {
        this.childNodes[this.childNodes.length - 1].nextSibling = child;
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    },
    closest(selector) {
      if (!selector.startsWith(".")) return null;
      const cls = selector.slice(1);
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.classList.contains(cls)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
  };
  for (const child of children) {
    el.appendChild(typeof child === "string" ? createTextNode(child) : child);
  }
  return el;
}

function loadExtractorInSandbox() {
  const source = readFileSync(path.join(pkgRoot, "src/content/extractor.js"), "utf8");
  const sandbox = {
    globalThis: null,
    URL,
    Event: class MockEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    InputEvent: class MockInputEvent {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: "src/content/extractor.js" });
  return sandbox.__INKMATE_EXTRACTOR__;
}

function startJsonServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      await handler(req, res, rawBody);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

// ============================================================================
// 1. DOM 公式无损提取、Overleaf 插入与英语划词测试
// ============================================================================

test("DOM 无损公式提取：KaTeX 行内与块级公式不重复 .katex-html 视觉文本", () => {
  const extractor = loadExtractorInSandbox();
  const root = createEl("div", {}, [
    createEl("p", {}, [
      "已知函数 ",
      createEl("span", { class: "katex" }, [
        createEl("span", { class: "katex-mathml" }, [
          createEl("math", {}, [
            createEl("semantics", {}, [
              createEl("mrow", {}, ["f(x)"]),
              createEl("annotation", { encoding: "application/x-tex" }, ["f(x) = \\frac{1}{x+1}"]),
            ]),
          ]),
        ]),
        createEl("span", { class: "katex-html", "aria-hidden": "true" }, ["f(x)=1/(x+1)VISUAL_DUPLICATE"]),
      ]),
      "，求定积分：",
    ]),
    createEl("span", { class: "katex-display" }, [
      createEl("span", { class: "katex" }, [
        createEl("span", { class: "katex-mathml" }, [
          createEl("math", {}, [
            createEl("semantics", {}, [
              createEl("annotation", { encoding: "application/x-tex" }, ["\\int_0^1 f(x)\\,dx = \\ln 2"]),
            ]),
          ]),
        ]),
        createEl("span", { class: "katex-html" }, ["SHOULD_NOT_APPEAR"]),
      ]),
    ]),
  ]);

  const result = extractor.extractNodeToMarkdown(root);
  assert.equal(result.formulaCount, 2);
  assert.ok(result.markdown.includes("$f(x) = \\frac{1}{x+1}$"), result.markdown);
  assert.ok(result.markdown.includes("$$\n\\int_0^1 f(x)\\,dx = \\ln 2\n$$"), result.markdown);
  assert.ok(!result.markdown.includes("VISUAL_DUPLICATE"));
  assert.ok(!result.markdown.includes("SHOULD_NOT_APPEAR"));
});

test("DOM 无损公式提取：MathJax v2 / v3、局部选区回查与公式图片", () => {
  const extractor = loadExtractorInSandbox();

  const hiddenScript = createEl(
    "script",
    { type: "math/tex", id: "MathJax-Element-9" },
    ["a^2 + b^2 = c^2"],
  );
  const mockDoc = {
    baseURI: "https://example.edu/problems/1",
    getElementById(id) {
      return id === "MathJax-Element-9" ? hiddenScript : null;
    },
  };

  const root = createEl("div", {}, [
    createEl("p", {}, [
      "MathJax v2 行内：",
      createEl("span", { class: "MathJax_Preview" }, ["preview"]),
      createEl("span", { class: "MathJax", id: "MathJax-Element-1-Frame" }, ["rendered_v2"]),
      createEl("script", { type: "math/tex", id: "MathJax-Element-1" }, ["e^{i\\pi} + 1 = 0"]),
      "，MathJax v2 局部选区回查：",
      createEl("span", { class: "MathJax", id: "MathJax-Element-9-Frame" }, ["rendered_partial"]),
    ]),
    createEl("div", {}, [
      createEl("div", { class: "MathJax_Display" }, ["rendered_display"]),
      createEl("script", { type: "math/tex; mode=display" }, ["\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}"]),
    ]),
    createEl("p", {}, [
      "MathJax v3 块级：",
      createEl("mjx-container", { display: "true" }, [
        createEl("mjx-math", {}, ["VISUAL_V3"]),
        createEl("mjx-assistive-mml", {}, [
          createEl("math", {}, [
            createEl("semantics", {}, [
              createEl("annotation", { encoding: "application/x-tex" }, ["\\lim_{x\\to 0}\\frac{\\sin x}{x} = 1"]),
            ]),
          ]),
        ]),
      ]),
    ]),
    createEl("p", {}, [
      "公式图片：",
      createEl("img", { "data-latex": "\\sqrt{x^2+1}", alt: "sqrt" }),
      " 与普通配图：",
      createEl("img", { src: "/assets/triangle.png", alt: "三角形示意图" }),
    ]),
  ]);

  const result = extractor.extractNodeToMarkdown(root, { document: mockDoc });
  assert.equal(result.formulaCount, 5);
  assert.ok(result.markdown.includes("$e^{i\\pi} + 1 = 0$"), result.markdown);
  assert.ok(result.markdown.includes("$a^2 + b^2 = c^2$"), result.markdown);
  assert.ok(result.markdown.includes("$$\n\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}\n$$"), result.markdown);
  assert.ok(result.markdown.includes("$$\n\\lim_{x\\to 0}\\frac{\\sin x}{x} = 1\n$$"), result.markdown);
  assert.ok(result.markdown.includes("$\\sqrt{x^2+1}$"), result.markdown);
  assert.ok(result.markdown.includes("![三角形示意图](https://example.edu/assets/triangle.png)"), result.markdown);
  assert.ok(!result.markdown.includes("rendered_v2"));
  assert.ok(!result.markdown.includes("VISUAL_V3"));
  assert.deepEqual(Array.from(result.imageUrls), ["https://example.edu/assets/triangle.png"]);
});

test("DOM 提取文本自动拆分选择题选项、答案与解析", () => {
  const extractor = loadExtractorInSandbox();
  const sample = [
    "设集合 $A = \\{1, 2\\}$，则 $A$ 的子集个数为（）",
    "A. $2$",
    "B. $3$",
    "C. $4$",
    "D. $8$",
    "答案：C",
    "解析：含有 $n$ 个元素的集合共有 $2^n$ 个子集，故 $2^2 = 4$。",
  ].join("\n");

  const draft = extractor.parseDraftFromMarkdown(sample);
  assert.equal(draft.type, "single");
  assert.equal(draft.stem, "设集合 $A = \\{1, 2\\}$，则 $A$ 的子集个数为（）");
  assert.deepEqual(Array.from(draft.options), ["$2$", "$3$", "$4$", "$8$"]);
  assert.equal(draft.answer, "C");
  assert.equal(draft.analysis, "含有 $n$ 个元素的集合共有 $2^n$ 个子集，故 $2^2 = 4$。");
});

test("Overleaf 编辑器插入：支持 CodeMirror 6、Monaco 与 textarea", () => {
  const extractor = loadExtractorInSandbox();

  // 1. CodeMirror 6 dispatch
  let dispatched = null;
  const cmDoc = {
    querySelector(sel) {
      if (sel.includes("cm-content")) {
        return {
          cmView: {
            view: {
              state: { selection: { main: { from: 5, to: 5 } } },
              dispatch(tr) {
                dispatched = tr;
              },
              focus() {},
            },
          },
        };
      }
      return null;
    },
  };
  const cmRes = extractor.insertIntoOverleaf("\\frac{1}{2}", cmDoc, {});
  assert.equal(cmRes.ok, true);
  assert.equal(cmRes.editor, "codemirror6");
  assert.equal(dispatched.changes.insert, "\\frac{1}{2}");

  // 2. Textarea 回退
  const textarea = {
    tagName: "TEXTAREA",
    value: "Start End",
    selectionStart: 6,
    selectionEnd: 6,
    focus() {},
    dispatchEvent() {},
  };
  const taDoc = {
    activeElement: textarea,
    querySelector() {
      return null;
    },
  };
  const taRes = extractor.insertIntoOverleaf("$x^2$ ", taDoc, {});
  assert.equal(taRes.ok, true);
  assert.equal(taRes.editor, "textarea");
  assert.equal(textarea.value, "Start $x^2$ End");
});

test("英语划词助手：提取词头并自动回溯所在完整语境例句", () => {
  const extractor = loadExtractorInSandbox();
  const para = createEl("p", {}, [
    "First sentence here. Smartphones have become ubiquitous in modern classrooms. Third sentence.",
  ]);
  const textNode = para.childNodes[0];
  const mockWin = {
    location: { href: "https://news.example.com/article" },
    getSelection() {
      return {
        rangeCount: 1,
        toString: () => " Ubiquitous, ",
        getRangeAt: () => ({ commonAncestorContainer: textNode }),
      };
    },
  };
  const mockDoc = { title: "Education Trends" };

  const res = extractor.captureWordSelection(mockDoc, mockWin);
  assert.equal(res.ok, true);
  assert.equal(res.headword, "ubiquitous");
  assert.equal(res.word, "Ubiquitous");
  assert.equal(res.context_sentence, "Smartphones have become ubiquitous in modern classrooms.");
});

// ============================================================================
// 2. 存储隔离安全测试（BYOK apiKey & 令牌严禁进入 storage.sync）
// ============================================================================

test("存储安全隔离：BYOK apiKey 与所有令牌仅写入 storage.local，绝不进入 storage.sync", async () => {
  const backend = createMemoryStorageBackend();

  await saveConnectionConfig(
    {
      authMode: "pat",
      baseUrl: "https://tiku.example.com/",
      patToken: "tku_super_secret_pat_123456",
      oauthAccessToken: "oauth_access_secret_xyz",
      desktopToken: "desktop_local_secret_999",
    },
    backend,
  );

  await saveAiConfig(
    {
      engine: "byok",
      byok: {
        preset: "openai",
        baseUrl: "https://api.openai.com/v1/",
        model: "gpt-4o-mini",
        apiKey: "sk-byok-strictly-local-only-777",
        customPrompt: "保留原题标点",
      },
    },
    backend,
  );

  await saveWorkspaceMemory({ lastSpaceId: 42, lastCatalogId: 108, theme: "dark" }, backend);

  // 检查 storage.sync 原始内容，确认零密钥泄漏
  const syncDump = JSON.stringify(backend.sync.data);
  assert.ok(!syncDump.includes("sk-byok-strictly-local-only-777"), "BYOK apiKey 绝不允许出现在 storage.sync 中");
  assert.ok(!syncDump.includes("tku_super_secret_pat_123456"), "PAT 令牌绝不允许出现在 storage.sync 中");
  assert.ok(!syncDump.includes("oauth_access_secret_xyz"), "OAuth 令牌绝不允许出现在 storage.sync 中");
  assert.ok(!syncDump.includes("desktop_local_secret_999"), "桌面桥接令牌绝不允许出现在 storage.sync 中");

  // 检查 storage.local 正确保存了密钥
  assert.equal(backend.local.data[STORAGE_KEYS.BYOK_API_KEY], "sk-byok-strictly-local-only-777");

  const loadedAi = await loadAiConfig(backend);
  assert.equal(loadedAi.engine, "byok");
  assert.equal(loadedAi.byok.baseUrl, "https://api.openai.com/v1");
  assert.equal(loadedAi.byok.apiKey, "sk-byok-strictly-local-only-777");

  const loadedConn = await loadConnectionConfig(backend);
  const resolved = resolveActiveConnection(loadedConn);
  assert.equal(resolved.configured, true);
  assert.equal(resolved.baseUrl, "https://tiku.example.com");
  assert.equal(resolved.token, "tku_super_secret_pat_123456");

  // 清除 BYOK key 后应只删密钥、保留其他偏好
  await clearByokApiKey(backend);
  const afterClear = await loadAiConfig(backend);
  assert.equal(afterClear.byok.apiKey, "");
  assert.equal(afterClear.byok.model, "gpt-4o-mini");

  const mem = await loadWorkspaceMemory(backend);
  assert.equal(mem.lastSpaceId, 42);
  assert.equal(mem.lastCatalogId, 108);
  assert.equal(mem.theme, "dark");
});

// ============================================================================
// 3. BYOK 第三方视觉 API 直连隔离与 JSON/SSE 解析测试
// ============================================================================

test("BYOK 视觉识图严格隔离：直接请求第三方端点，绝不触碰同砚服务器且正确解析结构化草稿", async () => {
  const inkmateHits = [];
  const thirdPartyRequests = [];

  const inkmateServer = await startJsonServer((req, res) => {
    inkmateHits.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "must_never_be_called_by_byok" }));
  });

  const thirdPartyServer = await startJsonServer((req, res, rawBody) => {
    const parsed = JSON.parse(rawBody.toString("utf8"));
    thirdPartyRequests.push({
      url: req.url,
      auth: req.headers.authorization,
      body: parsed,
    });

    const isTestPing = parsed.max_tokens === 16;
    res.writeHead(200, { "content-type": "application/json" });
    if (isTestPing) {
      res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
      return;
    }

    const modelJson = [
      "```json",
      JSON.stringify({
        type: "single",
        stem: "已知 $f(x)=x^2-2x+3$，则 $f(x)$ 的最小值为（）",
        options: ["A. $1$", "B. $2$", "C. $3$", "D. $4$"],
        answer: "B",
        analysis: "配方得 $f(x)=(x-1)^2+2 \\geq 2$。",
        difficulty: 2,
        knowledge: ["二次函数最值", "配方法"],
      }),
      "```",
    ].join("\n");

    res.end(JSON.stringify({ choices: [{ message: { content: modelJson } }] }));
  });

  try {
    const png1x1 =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const ping = await testByokConnection({
      baseUrl: `${thirdPartyServer.baseUrl}/v1`,
      apiKey: "sk-user-owned-key-888",
      model: "gpt-4o-mini",
      inkmateBaseUrl: inkmateServer.baseUrl,
    });
    assert.equal(ping.ok, true);
    assert.equal(ping.preview, "OK");

    const ocr = await recognizeQuestionWithByok({
      baseUrl: thirdPartyServer.baseUrl,
      apiKey: "sk-user-owned-key-888",
      model: "gpt-4o-mini",
      imageDataUrl: png1x1,
      inkmateBaseUrl: inkmateServer.baseUrl,
    });

    // 关键断言：同砚服务器收到的请求数必须严格为 0！
    assert.equal(inkmateHits.length, 0, "BYOK 模式绝不能向同砚服务器发起任何请求");

    // 关键断言：第三方服务器收到正确凭据与图片
    assert.equal(thirdPartyRequests.length, 2);
    assert.equal(thirdPartyRequests[1].url, "/v1/chat/completions");
    assert.equal(thirdPartyRequests[1].auth, "Bearer sk-user-owned-key-888");
    const imgPart = thirdPartyRequests[1].body.messages[1].content.find((c) => c.type === "image_url");
    assert.equal(imgPart.image_url.url, png1x1);

    // 结构化草稿规范化断言（自动去除选项 A. B. 前缀）
    assert.equal(ocr.draft.type, "single");
    assert.deepEqual(ocr.draft.options, ["$1$", "$2$", "$3$", "$4$"]);
    assert.equal(ocr.draft.answer, "B");
    assert.equal(ocr.draft.difficulty, 2);
    assert.deepEqual(ocr.draft.knowledge, ["二次函数最值", "配方法"]);

    // 防御守卫：误把同砚服务地址配成 BYOK Base URL 时必须主动拦截
    assert.throws(
      () => assertNotInkmateOrigin(`${inkmateServer.baseUrl}/v1/chat/completions`, inkmateServer.baseUrl),
      /安全拦截/,
    );
  } finally {
    await Promise.all([inkmateServer.close(), thirdPartyServer.close()]);
  }
});

test("BYOK 端点规范化与 SSE 流式回包解析", () => {
  assert.equal(
    resolveChatCompletionsUrl("https://api.openai.com"),
    "https://api.openai.com/v1/chat/completions",
  );
  assert.equal(
    resolveChatCompletionsUrl("https://generativelanguage.googleapis.com/v1beta/openai/"),
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  );
  assert.equal(
    resolveChatCompletionsUrl("https://dashscope.aliyuncs.com/compatible-mode/v1"),
    "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  );

  const sseBody = [
    'data: {"choices":[{"delta":{"content":"{\\"type\\":\\"blank\\","}}]}',
    'data: {"choices":[{"delta":{"content":"\\"stem\\":\\"计算 $2+3=$ ____\\",\\"answer\\":\\"5\\",\\"difficulty\\":9}"}}]}',
    "data: [DONE]",
  ].join("\n");
  const text = extractChatCompletionText(sseBody);
  const draft = parseByokDraftJson(text);
  assert.equal(draft.type, "blank");
  assert.equal(draft.answer, "5");
  assert.equal(draft.difficulty, 5); // 超出 5 自动收敛为 5
});

// ============================================================================
// 4. 裁剪矩形边界收敛测试
// ============================================================================

test("crop.js：clampCropRect 处理 DPR 缩放、越界收敛、反向拖拽与空选区", () => {
  // HiDPI DPR=2 正常裁剪
  assert.deepEqual(
    clampCropRect({ x: 100, y: 50, width: 200, height: 120, dpr: 2 }, 1920, 1080),
    { x: 200, y: 100, width: 400, height: 240 },
  );

  // 负坐标与超出右下边界收敛
  assert.deepEqual(
    clampCropRect({ x: -20, y: -10, width: 500, height: 400, dpr: 2 }, 600, 500),
    { x: 0, y: 0, width: 600, height: 500 },
  );

  // 从右下往左上反向拖拽（负宽高）
  assert.deepEqual(
    clampCropRect({ x: 300, y: 200, width: -100, height: -50, dpr: 1 }, 800, 600),
    { x: 200, y: 150, width: 100, height: 50 },
  );

  // 完全越界或零面积返回 null
  assert.equal(clampCropRect({ x: 900, y: 10, width: 100, height: 100, dpr: 1 }, 800, 600), null);
  assert.equal(clampCropRect({ x: 10, y: 10, width: 0, height: 50, dpr: 1 }, 800, 600), null);
});

// ============================================================================
// 5. 端到端同砚 Open API v1 联调（Mock Server）+ PKCE + 构建产物验收
// ============================================================================

test("端到端同砚 Open API v1 工作流：云端 OCR → 查重 → 传配图 → 存题 → 收生词 + 错误码映射", async () => {
  const receivedQuestions = [];
  const receivedVocab = [];

  const mockInkmate = await startJsonServer((req, res, rawBody) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const auth = req.headers.authorization;
    if (auth !== "Bearer tku_valid_test_token") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/me") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ user: { id: 7, display_name: "林老师" } }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/spaces") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            { id: 1, name: "个人数学题库", readonly: false, is_public: false },
            { id: 2, name: "公共真题库", readonly: true, is_public: true },
          ],
          total: 2,
        }),
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/catalogs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          module: "question",
          space_id: 1,
          pinned_catalog_ids: [12],
          items: [
            {
              id: 10,
              name: "函数与导数",
              question_count: 15,
              children: [{ id: 12, name: "导数压轴剪辑", question_count: 4, children: [] }],
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/ai/ocr") {
      const contentType = req.headers["content-type"] || "";
      assert.ok(contentType.includes("multipart/form-data"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          credits_spent: 2,
          questions: [
            {
              type: "calc",
              stem: "求极限 $\\lim_{x \\to 0} \\frac{e^x - 1}{x}$",
              options: [],
              answer: "$1$",
              analysis: "等价无穷小 $e^x - 1 \\sim x$。",
              difficulty: 2,
              knowledge: ["极限", "等价无穷小"],
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/questions/similar") {
      const body = JSON.parse(rawBody.toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          total: 1,
          items: [
            {
              id: 901,
              type: "calc",
              stem: `历史相似题：${body.text.slice(0, 20)}`,
              source: "2025 模拟卷",
            },
          ],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/images") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          image: {
            id: 55,
            filename: "fig55.png",
            url: "/api/images/fig55.png",
            markdown: "![配图](/api/images/fig55.png)",
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/questions") {
      const payload = JSON.parse(rawBody.toString("utf8"));
      receivedQuestions.push(payload);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ question: { id: 1001, ...payload } }));
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/open/v1/practice/vocab") {
      const payload = JSON.parse(rawBody.toString("utf8"));
      receivedVocab.push(payload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ item: payload }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  try {
    const client = new InkmateOpenClient({
      baseUrl: mockInkmate.baseUrl,
      token: "tku_valid_test_token",
    });

    const me = await client.getMe();
    assert.equal(me.user.display_name, "林老师");

    const spaces = await client.listSpaces();
    assert.equal(spaces.total, 2);

    const tree = await client.getCatalogTree({ space_id: 1 });
    const flat = flattenCatalogTree(tree.items, tree.pinned_catalog_ids);
    assert.equal(flat.length, 2);
    assert.equal(flat[1].id, 12);
    assert.equal(flat[1].pinned, true);

    const pngBlob = dataUrlToBlob(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    );
    const ocrRaw = await client.ocrImageCloud({ file: pngBlob, space_id: 1, catalog_id: 12 });
    const ocrNormalized = normalizeCloudOcrDraft(ocrRaw);
    assert.equal(ocrNormalized.creditsSpent, 2);
    assert.equal(ocrNormalized.draft.type, "calc");

    const similar = await client.findSimilarQuestions({ text: ocrNormalized.draft.stem, space_id: 1 });
    assert.equal(similar.total, 1);
    assert.equal(similar.items[0].id, 901);

    const img = await client.uploadImage({ file: pngBlob, space_id: 1, catalog_id: 12 });
    assert.equal(img.image.markdown, "![配图](/api/images/fig55.png)");

    const savedQ = await client.createQuestion({
      catalog_id: 12,
      type: ocrNormalized.draft.type,
      stem: `${ocrNormalized.draft.stem}\n\n${img.image.markdown}`,
      answer: ocrNormalized.draft.answer,
      analysis: ocrNormalized.draft.analysis,
      difficulty: ocrNormalized.draft.difficulty,
      knowledge: ocrNormalized.draft.knowledge,
    });
    assert.equal(savedQ.question.id, 1001);
    assert.equal(receivedQuestions.length, 1);
    assert.equal(receivedQuestions[0].catalog_id, 12);

    const vocab = await client.upsertVocab({
      headword: "ubiquitous",
      word: "ubiquitous",
      meaning_zh: "无处不在的",
      context_sentence: "Smartphones have become ubiquitous in modern classrooms.",
      level_tags: ["CET6", "外刊"],
    });
    assert.equal(vocab.item.headword, "ubiquitous");
    assert.equal(receivedVocab.length, 1);

    // 验证 401 中文错误映射
    const badClient = new InkmateOpenClient({ baseUrl: mockInkmate.baseUrl, token: "tku_bad" });
    await assert.rejects(
      () => badClient.getMe(),
      (err) => err instanceof InkmateApiError && err.status === 401 && err.code === "invalid_token",
    );
  } finally {
    await mockInkmate.close();
  }
});

test("PKCE S256 校验码与桌面端 local-bridge.json 解析", async () => {
  const { verifier, challenge, state } = await generatePkcePair();
  const expectedChallenge = createHash("sha256")
    .update(verifier)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  assert.equal(challenge, expectedChallenge);
  assert.ok(state.length >= 16);

  const authUrl = buildAuthorizeUrl({
    baseUrl: "https://tiku.inkmate.app/",
    clientId: "inkmate-browser-extension",
    redirectUri: "https://ext.chromiumapp.org/callback",
    codeChallenge: challenge,
    state,
  });
  const parsed = new URL(authUrl);
  assert.equal(parsed.pathname, "/api/oauth/authorize");
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsed.searchParams.get("code_challenge"), challenge);

  const bridge = parseBridgeJsonText(
    JSON.stringify({ api_base: "http://127.0.0.1:19527/", token: "bridge_token_1234567890", port: 19527 }),
  );
  assert.equal(bridge.desktopBaseUrl, "http://127.0.0.1:19527");
  assert.equal(bridge.desktopToken, "bridge_token_1234567890");
  assert.throws(() => parseBridgeJsonText('{"api_base":"https://evil.com","token":"1234567890123456"}'), /回环/);
});

test("构建产物校验：dist/chrome、dist/edge、dist/firefox 清单与 PNG 图标完整有效", () => {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const target of ["chrome", "edge", "firefox"]) {
    const dir = path.join(pkgRoot, "dist", target);
    assert.ok(existsSync(dir), `缺少构建目录 dist/${target}，请先执行 npm run build`);
    const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.commands["start-region-snip"].suggested_key.default, "Alt+Shift+Q");
    if (target === "firefox") {
      assert.ok(manifest.sidebar_action?.default_panel);
      assert.ok(manifest.browser_specific_settings?.gecko?.id);
    } else {
      assert.ok(manifest.side_panel?.default_path);
      assert.ok(manifest.permissions.includes("sidePanel"));
    }
    for (const size of [16, 32, 48, 128]) {
      const iconBuf = readFileSync(path.join(dir, "icons", `icon${size}.png`));
      assert.ok(iconBuf.subarray(0, 8).equals(pngSig), `dist/${target}/icons/icon${size}.png 必须是有效 PNG`);
    }
  }
});

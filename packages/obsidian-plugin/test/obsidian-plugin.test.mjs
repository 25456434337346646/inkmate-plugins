import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { InkmateApiClient } from "../dist/esm/api-client.js";
import {
  buildCardFilePath,
  isConflictFilePath,
  parseKnowledgeCardMarkdown,
  pushKnowledgeCardNote,
  renderKnowledgeCardMarkdown,
  syncKnowledgeSpaces,
} from "../dist/esm/card-sync.js";
import {
  discoverDesktopBridge,
  INKMATE_OBSIDIAN_REDIRECT_URI,
  OAuthFlowCoordinator,
  resolveConnection,
} from "../dist/esm/connection.js";
import { parseFrontmatter, updateNoteFrontmatter } from "../dist/esm/frontmatter.js";
import { parseQuestionFromMarkdown, pushMarkdownQuestion } from "../dist/esm/markdown-push.js";
import {
  extractTikuQuestionIds,
  parseInlineTikuReferences,
  parseQuestionBlockSource,
  QuestionCache,
  renderQuestionCardHtml,
  resolveQuestionBlock,
} from "../dist/esm/question-embed.js";
import { DEFAULT_SETTINGS, normalizeSettings } from "../dist/esm/settings.js";

/** 基于真实临时目录的 Vault 适配器，用于端到端验证磁盘读写与 .conflict 文件落盘 */
function createFsVaultAdapter(rootDir) {
  const resolvePath = (rel) => path.join(rootDir, rel.replace(/^\/+/, ""));
  return {
    async exists(filePath) {
      return existsSync(resolvePath(filePath));
    },
    async read(filePath) {
      return readFileSync(resolvePath(filePath), "utf8");
    },
    async write(filePath, content) {
      const full = resolvePath(filePath);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    },
    async ensureFolder(folderPath) {
      mkdirSync(resolvePath(folderPath), { recursive: true });
    },
    async listMarkdownFiles(folderPath) {
      const base = resolvePath(folderPath);
      if (!existsSync(base)) return [];
      const results = [];
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile() && entry.name.endsWith(".md")) {
            results.push(path.relative(rootDir, full).replace(/\\/g, "/"));
          }
        }
      };
      walk(base);
      return results.sort();
    },
  };
}

/** 启动可编程的同砚 Open API v1 + OAuth2 模拟服务器 */
async function startMockInkmateServer() {
  const state = {
    spaces: [
      { id: 1, name: "高等数学", is_public: false, readonly: false, domain_profile_key: "math", sort: 0, created_at: "2026-01-01T00:00:00Z" },
      { id: 2, name: "公共题库", is_public: true, readonly: true, domain_profile_key: "math", sort: 1, created_at: "2026-01-01T00:00:00Z" },
    ],
    cards: new Map([
      [
        101,
        {
          id: 101,
          space_id: 1,
          catalog_id: 10,
          title: "拉格朗日中值定理",
          kind: "theorem",
          summary: "连接函数增量与导数的核心定理",
          kp_name: "微分中值定理",
          body: "设 $f(x)$ 在 $[a,b]$ 上连续，在 $(a,b)$ 内可导，则存在 $\\xi \\in (a,b)$ 使 $f(b)-f(a)=f'(\\xi)(b-a)$。\n\n前置依赖参见 [[罗尔定理]] 与 [[费马引理]]。",
          revision: 2,
          segment_count: 2,
          segments: [
            { id: 1, kind: "proof", title: "辅助函数法", body: "构造 $F(x)=f(x)-f(a)-\\frac{f(b)-f(a)}{b-a}(x-a)$，应用 [[罗尔定理]] 即证。", position: 0 },
            { id: 2, kind: "remark", title: "", body: "几何意义：存在切线与割线平行。", position: 1 },
          ],
          prerequisites: [
            { id: 100, title: "罗尔定理", kind: "theorem" },
            { id: 99, title: "费马引理", kind: "lemma" },
          ],
          dependents: [],
        },
      ],
      [
        201,
        {
          id: 201,
          space_id: 2,
          catalog_id: 20,
          title: "公开卡片示例",
          kind: "note",
          summary: "位于只读空间",
          kp_name: "示例",
          body: "只读空间中的卡片内容。",
          revision: 1,
          segment_count: 0,
          segments: [],
          prerequisites: [],
          dependents: [],
        },
      ],
    ]),
    questions: new Map([
      [
        501,
        {
          id: 501,
          catalog_id: 12,
          type: "single",
          type_label: "单选题",
          numbering_mode: "grouped",
          sub_questions: [],
          difficulty: 3,
          title: "重要极限",
          number: "1",
          year: 2026,
          stem: "求极限 $\\lim_{x \\to 0} \\frac{\\sin x}{x}$ 的值为（ ）。",
          options: ["$0$", "$1$", "$\\infty$", "不存在"],
          answer: "B",
          analysis: "由第一重要极限或洛必达法则立得结果为 $1$。",
          analysis_methods: ["由第一重要极限或洛必达法则立得结果为 $1$。"],
          extra_blocks: {},
          translation: "",
          source: "2026 模拟卷",
          region: "全国",
          tags: ["极限", "必考"],
          knowledge: ["第一重要极限", "洛必达法则"],
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    ]),
    nextCardId: 300,
    nextQuestionId: 600,
    requests: [],
    lastOAuthTokenRequest: null,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.requests.push({ method: req.method, path: url.pathname, search: url.search, body: rawBody });

    const sendJson = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    // OAuth2 PKCE 换取令牌接口
    if (req.method === "POST" && url.pathname === "/api/oauth/token") {
      const params = new URLSearchParams(rawBody);
      state.lastOAuthTokenRequest = Object.fromEntries(params.entries());
      if (params.get("code") !== "auth_code_ok" || !params.get("code_verifier")) {
        return sendJson(400, { error: "invalid_grant", error_description: "授权码无效" });
      }
      return sendJson(200, {
        access_token: "oauth_access_token_xyz123",
        refresh_token: "oauth_refresh_token_abc",
        expires_in: 7200,
        scope: "spaces:read questions:read questions:write knowledge:read knowledge:write",
      });
    }

    // 鉴权校验
    const auth = req.headers.authorization || "";
    if (!auth.startsWith("Bearer ") || auth.slice(7).length < 5) {
      return sendJson(401, { error: "invalid_token", error_description: "缺少有效 Bearer 令牌" });
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/me") {
      return sendJson(200, { user: { id: 7, display_name: "同砚测试用户" } });
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/spaces") {
      return sendJson(200, { items: state.spaces, total: state.spaces.length });
    }

    if (req.method === "GET" && url.pathname === "/api/open/v1/catalogs") {
      return sendJson(200, {
        module: url.searchParams.get("module") || "question",
        space_id: null,
        items: [{ id: 12, name: "高等数学", module: "question", parent_id: null, space_id: 1, sort: 0, created_at: "", question_count: 1, card_count: 0, children: [] }],
        pinned_catalog_ids: [],
      });
    }

    // GET / POST /api/open/v1/knowledge
    if (req.method === "GET" && url.pathname === "/api/open/v1/knowledge") {
      const spaceIdParam = url.searchParams.get("space_id");
      const spaceId = spaceIdParam ? Number(spaceIdParam) : null;
      const items = [...state.cards.values()]
        .filter((c) => (spaceId === null ? true : c.space_id === spaceId))
        .map(({ segments: _s, prerequisites: _p, dependents: _d, ...summary }) => summary);
      return sendJson(200, { items, total: items.length, page: 1, page_size: 100 });
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/knowledge") {
      const payload = JSON.parse(rawBody);
      const id = state.nextCardId++;
      const created = {
        id,
        space_id: payload.space_id ?? 1,
        catalog_id: payload.catalog_id ?? null,
        title: payload.title,
        kind: payload.kind ?? "definition",
        summary: payload.summary ?? "",
        kp_name: payload.kp_name ?? "",
        body: payload.body ?? "",
        revision: 1,
        segment_count: 0,
        segments: [],
        prerequisites: [],
        dependents: [],
      };
      state.cards.set(id, created);
      return sendJson(201, { card: created });
    }

    // GET / PATCH /api/open/v1/knowledge/:id
    const cardMatch = url.pathname.match(/^\/api\/open\/v1\/knowledge\/(\d+)$/);
    if (cardMatch) {
      const id = Number(cardMatch[1]);
      const card = state.cards.get(id);
      if (!card) return sendJson(404, { error: "not_found", error_description: "卡片不存在" });

      if (req.method === "GET") {
        return sendJson(200, { card });
      }
      if (req.method === "PATCH") {
        const patch = JSON.parse(rawBody);
        if (typeof patch.revision === "number" && patch.revision !== card.revision) {
          return sendJson(409, {
            error: "conflict",
            error_description: `修订号冲突：期望 ${card.revision}，实际收到 ${patch.revision}`,
          });
        }
        const updated = {
          ...card,
          ...(typeof patch.title === "string" ? { title: patch.title } : {}),
          ...(typeof patch.kind === "string" ? { kind: patch.kind } : {}),
          ...(typeof patch.body === "string" ? { body: patch.body } : {}),
          ...(typeof patch.summary === "string" ? { summary: patch.summary } : {}),
          ...(typeof patch.kp_name === "string" ? { kp_name: patch.kp_name } : {}),
          ...(patch.catalog_id === null || typeof patch.catalog_id === "number"
            ? { catalog_id: patch.catalog_id }
            : {}),
          revision: card.revision + 1,
        };
        state.cards.set(id, updated);
        return sendJson(200, { card: updated });
      }
    }

    // GET / POST /api/open/v1/questions
    if (req.method === "GET" && url.pathname === "/api/open/v1/questions") {
      const keyword = (url.searchParams.get("keyword") || "").trim();
      const items = [...state.questions.values()].filter((q) => {
        if (!keyword) return true;
        return (
          q.stem.includes(keyword) ||
          q.analysis.includes(keyword) ||
          q.knowledge.some((k) => k.includes(keyword))
        );
      });
      return sendJson(200, { items, total: items.length, page: 1, page_size: 20, total_pages: 1 });
    }

    if (req.method === "POST" && url.pathname === "/api/open/v1/questions") {
      const payload = JSON.parse(rawBody);
      if (!payload.stem || !payload.catalog_id) {
        return sendJson(400, { error: "invalid_request", error_description: "stem 与 catalog_id 必填" });
      }
      const id = state.nextQuestionId++;
      const created = {
        id,
        catalog_id: payload.catalog_id,
        type: payload.type || "answer",
        type_label: payload.type_label || "",
        numbering_mode: "grouped",
        sub_questions: [],
        difficulty: payload.difficulty ?? 3,
        title: payload.title || "",
        number: payload.number || "",
        year: payload.year ?? null,
        stem: payload.stem,
        options: payload.options ?? [],
        answer: payload.answer || "",
        analysis: payload.analysis || "",
        analysis_methods: payload.analysis ? [payload.analysis] : [],
        extra_blocks: {},
        translation: payload.translation || "",
        source: payload.source || "",
        region: payload.region || "",
        tags: payload.tags ?? [],
        knowledge: payload.knowledge ?? [],
        created_at: "2026-12-23T00:00:00Z",
        updated_at: "2026-12-23T00:00:00Z",
      };
      state.questions.set(id, created);
      return sendJson(201, { question: created });
    }

    const qMatch = url.pathname.match(/^\/api\/open\/v1\/questions\/(\d+)$/);
    if (qMatch && req.method === "GET") {
      const q = state.questions.get(Number(qMatch[1]));
      if (!q) return sendJson(404, { error: "not_found", error_description: "题目不存在" });
      return sendJson(200, { question: q });
    }

    return sendJson(404, { error: "not_found", error_description: `未匹配路径 ${url.pathname}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// =========================================================================
// 1. Frontmatter 序列化 / 反序列化 Round-Trip 与自定义属性保留
// =========================================================================

test("Knowledge card YAML Frontmatter, [[wiki links]], and segments round-trip", () => {
  const card = {
    id: 101,
    space_id: 1,
    catalog_id: 10,
    title: "拉格朗日中值定理",
    kind: "theorem",
    summary: "核心结论：区间上平均变化率等于某点瞬时变化率",
    kp_name: "微分中值定理",
    body: "若 $f(x)$ 满足条件，则存在 $\\xi$。详见 [[罗尔定理]] 与 [[柯西中值定理|柯西定理]]。",
    revision: 4,
    segment_count: 2,
    segments: [
      { id: 1, kind: "proof", title: "构造辅助函数", body: "令 $g(x)=f(x)-kx$，由 [[罗尔定理]] 可得。", position: 0 },
      { id: 2, kind: "example", title: "", body: "证明 $\\ln(1+x) < x$（$x>0$）。", position: 1 },
    ],
    prerequisites: [
      { id: 100, title: "罗尔定理", kind: "theorem" },
      { id: 99, title: "连续函数性质", kind: "property" },
    ],
    dependents: [],
  };

  const syncedAt = "2026-12-23T08:00:00.000Z";
  const md = renderKnowledgeCardMarkdown(card, {
    syncedAt,
    customFrontmatter: { aliases: ["Lagrange MVT"], cssclasses: ["math-card"] },
  });

  // 验证标准 Frontmatter 键与双链结构
  assert.match(md, /^---\n/);
  assert.match(md, /inkmate_id: 101/);
  assert.match(md, /space_id: 1/);
  assert.match(md, /catalog_id: 10/);
  assert.match(md, /kind: theorem/);
  assert.match(md, /revision: 4/);
  assert.match(md, /kp_name: 微分中值定理/);
  assert.match(md, /"\[\[罗尔定理\]\]"/);
  assert.match(md, /## \[proof\] 构造辅助函数/);
  assert.match(md, /## \[example\]/);

  // 反序列化 Round-trip
  const parsed = parseKnowledgeCardMarkdown(md, card.title);
  assert.equal(parsed.inkmateId, 101);
  assert.equal(parsed.spaceId, 1);
  assert.equal(parsed.catalogId, 10);
  assert.equal(parsed.kind, "theorem");
  assert.equal(parsed.revision, 4);
  assert.equal(parsed.kpName, "微分中值定理");
  assert.equal(parsed.summary, card.summary);
  assert.deepEqual(parsed.prerequisites, ["[[罗尔定理]]", "[[连续函数性质]]"]);
  assert.deepEqual(parsed.prerequisiteTitles, ["罗尔定理", "连续函数性质"]);
  assert.equal(parsed.syncedAt, syncedAt);
  assert.equal(parsed.introBody, card.body);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].kind, "proof");
  assert.equal(parsed.segments[0].title, "构造辅助函数");
  assert.match(parsed.segments[0].body, /\[\[罗尔定理\]\]/);
  assert.equal(parsed.segments[1].kind, "example");
  assert.equal(parsed.segments[1].title, "");
  assert.deepEqual(parsed.wikiLinks, ["罗尔定理", "柯西中值定理"]);
  assert.deepEqual(parsed.customFrontmatter.aliases, ["Lagrange MVT"]);
  assert.deepEqual(parsed.customFrontmatter.cssclasses, ["math-card"]);

  // 局部更新 Frontmatter 不破坏自定义属性与正文
  const patched = updateNoteFrontmatter(md, { revision: 5 });
  const reparsed = parseFrontmatter(patched);
  assert.equal(reparsed.data.revision, 5);
  assert.deepEqual(reparsed.data.aliases, ["Lagrange MVT"]);
  assert.match(reparsed.body, /## \[proof\] 构造辅助函数/);
});

// =========================================================================
// 2. 三种连接方式：PAT / OAuth2 PKCE + Obsidian 协议回调 / 桌面端桥接
// =========================================================================

test("Connection resolution: PAT, Desktop Bridge auto-detect, and OAuth2 PKCE protocol callback", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "inkmate-obs-conn-"));
  const mockServer = await startMockInkmateServer();
  try {
    // 桌面端 local-bridge.json 探测
    const bridgeFile = path.join(tmp, "local-bridge.json");
    writeFileSync(
      bridgeFile,
      JSON.stringify({
        version: 1,
        pid: 43210,
        port: 18765,
        api_base: "http://127.0.0.1:18765",
        token: "bridge_secret_token_0123456789",
        started_at: "2026-12-23T00:00:00.000Z",
      }),
    );

    const bridge = discoverDesktopBridge({ bridgeFile });
    assert.ok(bridge);
    assert.equal(bridge.port, 18765);

    const resolvedAuto = resolveConnection({
      connectionMode: "auto",
      baseUrl: "https://inkmate.work",
      patToken: "tku_fallback",
      oauthAccessToken: "",
      desktopBridgePath: bridgeFile,
    });
    assert.equal(resolvedAuto?.mode, "desktop-bridge");
    assert.equal(resolvedAuto?.baseUrl, "http://127.0.0.1:18765");

    const resolvedPat = resolveConnection({
      connectionMode: "pat",
      baseUrl: "https://inkmate.work/",
      patToken: "tku_valid_pat",
      oauthAccessToken: "",
      desktopBridgePath: bridgeFile,
    });
    assert.deepEqual(resolvedPat, {
      mode: "pat",
      baseUrl: "https://inkmate.work",
      token: "tku_valid_pat",
    });

    // OAuth2 PKCE + obsidian://inkmate-callback 协议回调
    const coordinator = new OAuthFlowCoordinator();
    const login = await coordinator.startLogin({
      baseUrl: mockServer.baseUrl,
      clientId: "qbk_obsidian_public",
    });
    const authUrl = new URL(login.authorizeUrl);
    assert.equal(authUrl.pathname, "/api/oauth/authorize");
    assert.equal(authUrl.searchParams.get("redirect_uri"), INKMATE_OBSIDIAN_REDIRECT_URI);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("state"), login.state);

    // 校验错误 state 被拦截（防 CSRF）
    await assert.rejects(
      () => coordinator.handleProtocolCallback({ code: "auth_code_ok", state: "tampered_state" }),
      /state 校验失败/,
    );

    // 重新发起并正常完成换票
    const login2 = await coordinator.startLogin({
      baseUrl: mockServer.baseUrl,
      clientId: "qbk_obsidian_public",
    });
    const callbackResult = await coordinator.handleProtocolCallback({
      code: "auth_code_ok",
      state: login2.state,
    });
    assert.equal(callbackResult.accessToken, "oauth_access_token_xyz123");
    assert.equal(mockServer.state.lastOAuthTokenRequest.redirect_uri, "obsidian://inkmate-callback");
    assert.equal(mockServer.state.lastOAuthTokenRequest.client_id, "qbk_obsidian_public");
    assert.ok(mockServer.state.lastOAuthTokenRequest.code_verifier.length >= 43);
  } finally {
    await mockServer.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. 知识卡片双向同步 + .conflict 零静默覆盖冲突保护
// =========================================================================

test("Bidirectional knowledge card sync, push create/update, and zero-silent-overwrite conflict files", async () => {
  const vaultRoot = mkdtempSync(path.join(tmpdir(), "inkmate-obs-vault-"));
  const mockServer = await startMockInkmateServer();
  try {
    const vault = createFsVaultAdapter(vaultRoot);
    const client = new InkmateApiClient({ baseUrl: mockServer.baseUrl, token: "tku_sync_token" });

    // Step 1: 仅同步空间 1（高等数学），验证不会拉取空间 2
    const report1 = await syncKnowledgeSpaces(client, vault, {
      syncFolder: "Inkmate/Knowledge",
      selectedSpaceIds: [1],
      mode: "bidirectional",
      syncState: {},
      now: new Date("2026-12-23T08:00:00Z"),
    });

    assert.equal(report1.spacesSynced, 1);
    assert.equal(report1.pulledNew.length, 1);
    assert.equal(report1.conflicts.length, 0);

    const cardPath = buildCardFilePath("Inkmate/Knowledge", "高等数学", "拉格朗日中值定理", 101);
    assert.equal(cardPath, "Inkmate/Knowledge/高等数学/拉格朗日中值定理.md");
    assert.equal(await vault.exists(cardPath), true);
    assert.equal(
      await vault.exists("Inkmate/Knowledge/公共题库/公开卡片示例.md"),
      false,
      "未选中的空间不应被拉取",
    );

    const pulledContent = await vault.read(cardPath);
    assert.match(pulledContent, /inkmate_id: 101/);
    assert.match(pulledContent, /revision: 2/);
    assert.match(pulledContent, /\[\[罗尔定理\]\]/);
    assert.match(pulledContent, /## \[proof\] 辅助函数法/);

    // Step 2: 本地编辑引言并双向同步 -> 自动 PATCH 推回远端，且不重复拼接 segments
    const localEdited = pulledContent.replace(
      "前置依赖参见 [[罗尔定理]] 与 [[费马引理]]。",
      "前置依赖参见 [[罗尔定理]]、[[费马引理]] 与本地补充说明。",
    );
    await vault.write(cardPath, localEdited);

    const report2 = await syncKnowledgeSpaces(client, vault, {
      syncFolder: "Inkmate/Knowledge",
      selectedSpaceIds: [1],
      mode: "bidirectional",
      syncState: report1.syncState,
      now: new Date("2026-12-23T08:05:00Z"),
    });

    assert.equal(report2.pushedUpdated.length, 1);
    assert.equal(report2.conflicts.length, 0);
    assert.equal(mockServer.state.cards.get(101).revision, 3);
    assert.match(mockServer.state.cards.get(101).body, /本地补充说明/);
    assert.doesNotMatch(
      mockServer.state.cards.get(101).body,
      /## \[proof\]/,
      "PATCH body 不应把已有的 segments 重复写回 card.body",
    );

    const afterPushMd = await vault.read(cardPath);
    assert.equal(parseFrontmatter(afterPushMd).data.revision, 3);

    // Step 3: 制造双向并发冲突 —— 远端 revision 升至 4 且本地正文也修改
    const remoteCard = mockServer.state.cards.get(101);
    remoteCard.revision = 4;
    remoteCard.body = "远端协作者修订版正文（revision 4）。";

    const localConflictEdit = afterPushMd.replace("本地补充说明", "本地珍贵未保存笔记修改");
    await vault.write(cardPath, localConflictEdit);

    const report3 = await syncKnowledgeSpaces(client, vault, {
      syncFolder: "Inkmate/Knowledge",
      selectedSpaceIds: [1],
      mode: "bidirectional",
      syncState: report2.syncState,
      now: new Date("2026-12-23T08:10:15Z"),
    });

    assert.equal(report3.conflicts.length, 1);
    const conflictPath = report3.conflicts[0].conflictPath;
    assert.equal(isConflictFilePath(conflictPath), true);
    assert.match(conflictPath, /拉格朗日中值定理\.conflict-\d{8}-\d{6}\.md$/);
    assert.equal(await vault.exists(conflictPath), true);

    // 关键断言：用户原笔记绝未被静默覆盖！
    const preservedLocal = await vault.read(cardPath);
    assert.equal(preservedLocal, localConflictEdit, "冲突时绝不允许覆盖用户本地笔记");
    assert.match(preservedLocal, /本地珍贵未保存笔记修改/);

    // 冲突副本包含远端 revision 4 的最新内容
    const conflictContent = await vault.read(conflictPath);
    assert.match(conflictContent, /revision: 4/);
    assert.match(conflictContent, /远端协作者修订版正文（revision 4）/);

    // Step 4: 直接主动推送旧 revision 触发服务端 409 conflict -> 同样生成 .conflict 副本且不覆盖原文件
    const push409 = await pushKnowledgeCardNote(client, vault, cardPath, {
      defaultSpaceId: 1,
      syncState: report3.syncState,
      now: new Date("2026-12-23T08:10:15Z"),
    });
    assert.equal(push409.action, "conflict");
    assert.ok(push409.conflictPath);
    assert.notEqual(push409.conflictPath, conflictPath, "同秒二次冲突应自动递增后缀避免覆盖前一份冲突副本");
    assert.equal(await vault.read(cardPath), localConflictEdit);

    // Step 5: 本地新建未绑定 inkmate_id 的知识卡片 -> POST 创建并写回 inkmate_id，且忽略 .conflict 文件
    const newLocalCardPath = "Inkmate/Knowledge/高等数学/柯西中值定理.md";
    await vault.write(
      newLocalCardPath,
      "---\nkind: theorem\nsummary: 参数形式中值定理\nkp_name: 微分中值定理\n---\n\n参见 [[拉格朗日中值定理]]。",
    );

    const report4 = await syncKnowledgeSpaces(client, vault, {
      syncFolder: "Inkmate/Knowledge",
      selectedSpaceIds: [1],
      mode: "bidirectional",
      pushNewLocalCards: true,
      syncState: report3.syncState,
      now: new Date("2026-12-23T08:20:00Z"),
    });

    assert.equal(report4.pushedCreated.length, 1, "仅应推送新建卡片，绝不可把 .conflict 副本作为新卡片推送");
    assert.equal(report4.pushedCreated[0], newLocalCardPath);
    const createdNoteFm = parseFrontmatter(await vault.read(newLocalCardPath)).data;
    assert.equal(createdNoteFm.inkmate_id, 300);
    assert.equal(createdNoteFm.revision, 1);

    // Step 6: 远端更新且本地未改（快进拉取）-> 正常更新本地并保留自定义 Frontmatter
    const withCustomFm = updateNoteFrontmatter(await vault.read(newLocalCardPath), { aliases: ["Cauchy MVT"] });
    await vault.write(newLocalCardPath, withCustomFm);
    const createdRemote = mockServer.state.cards.get(300);
    createdRemote.revision = 2;
    createdRemote.body = "远端快进更新正文：若 $g'(x) \\ne 0$，则存在 $\\xi$ 满足比值等于导数之比。";

    const report5 = await syncKnowledgeSpaces(client, vault, {
      syncFolder: "Inkmate/Knowledge",
      selectedSpaceIds: [1],
      mode: "pull-only",
      syncState: report4.syncState,
      now: new Date("2026-12-23T08:25:00Z"),
    });
    assert.ok(report5.pulledUpdated.includes(newLocalCardPath));
    const fastForwarded = await vault.read(newLocalCardPath);
    assert.equal(parseFrontmatter(fastForwarded).data.revision, 2);
    assert.deepEqual(parseFrontmatter(fastForwarded).data.aliases, ["Cauchy MVT"]);
    assert.match(fastForwarded, /远端快进更新正文/);
  } finally {
    await mockServer.close();
    rmSync(vaultRoot, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. [[tiku:ID]] 行内引用解析与 ```inkmate-question 代码块解析与渲染
// =========================================================================

test("Inline [[tiku:ID]] parsing, inkmate-question block resolution, and collapsible answer rendering", async () => {
  const sampleNote = [
    "复习 [[tiku:501]] 以及别名 [[tiku:502|重点压轴题]]。",
    "行内代码中的 `[[tiku:999]]` 不应被解析。",
    "```markdown",
    "围栏代码块里的 [[tiku:888]] 也不应被解析。",
    "```",
  ].join("\n");

  const refs = parseInlineTikuReferences(sampleNote);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].questionId, 501);
  assert.equal(refs[0].alias, undefined);
  assert.equal(refs[1].questionId, 502);
  assert.equal(refs[1].alias, "重点压轴题");
  assert.deepEqual(extractTikuQuestionIds(sampleNote), [501, 502]);

  // 代码块语法解析
  assert.deepEqual(parseQuestionBlockSource("id: 501"), {
    ids: [501],
    limit: 3,
    openAnswer: false,
  });
  assert.deepEqual(parseQuestionBlockSource("501"), {
    ids: [501],
    limit: 3,
    openAnswer: false,
  });
  assert.deepEqual(parseQuestionBlockSource("keyword: 洛必达\nspace_id: 1\nlimit: 5\nshow_answer: true"), {
    ids: [],
    keyword: "洛必达",
    spaceId: 1,
    limit: 5,
    openAnswer: true,
  });

  const mockServer = await startMockInkmateServer();
  try {
    const client = new InkmateApiClient({ baseUrl: mockServer.baseUrl, token: "tku_embed_token" });
    const cache = new QuestionCache();

    // 按 ID 拉取 + 缓存命中
    const byId = await resolveQuestionBlock(client, "id: 501", cache);
    assert.equal(byId.errors.length, 0);
    assert.equal(byId.questions.length, 1);
    assert.equal(byId.questions[0].id, 501);

    const reqCountBeforeCache = mockServer.state.requests.length;
    const byIdCached = await resolveQuestionBlock(client, "id: 501", cache);
    assert.equal(byIdCached.questions.length, 1);
    assert.equal(mockServer.state.requests.length, reqCountBeforeCache, "缓存命中不应重复请求网络");

    // 按 keyword 拉取
    const byKeyword = await resolveQuestionBlock(client, "keyword: 洛必达\nshow_answer: true", cache);
    assert.equal(byKeyword.questions.length, 1);
    assert.equal(byKeyword.query.openAnswer, true);

    // HTML 渲染包含题干、选项与折叠答案解析
    const collapsedHtml = renderQuestionCardHtml(byId.questions[0], { openAnswer: false });
    assert.match(collapsedHtml, /inkmate-question-card/);
    assert.match(collapsedHtml, /单选题/);
    assert.match(collapsedHtml, /#501/);
    assert.match(collapsedHtml, /A\./);
    assert.match(collapsedHtml, /<details class="inkmate-answer-details"><summary>查看答案与解析<\/summary>/);
    assert.match(collapsedHtml, /答案：.*B/);
    assert.match(collapsedHtml, /解析：.*第一重要极限/);

    const expandedHtml = renderQuestionCardHtml(byId.questions[0], { openAnswer: true });
    assert.match(expandedHtml, /<details class="inkmate-answer-details" open>/);
  } finally {
    await mockServer.close();
  }
});

// =========================================================================
// 5. Markdown 笔记推题入库与防重复推送写回 inkmate_question_id
// =========================================================================

test("Markdown-to-question push (structured sections & --- separator) with duplicate-push protection", async () => {
  const mockServer = await startMockInkmateServer();
  try {
    const client = new InkmateApiClient({ baseUrl: mockServer.baseUrl, token: "tku_push_token" });

    // 格式 A：Frontmatter + 显式标题分段
    const structuredNote = [
      "---",
      "catalog_id: 12",
      "type: 单选题",
      "difficulty: 4",
      "knowledge:",
      "  - 导数与微分",
      "  - 洛必达法则",
      "tags: [模拟题, 易错]",
      "source: 2026 春季模考",
      "custom_field: keep_me",
      "---",
      "",
      "# 题干",
      "",
      "已知 $f(x)=x^3-3x$，则 $f(x)$ 的极大值为（ ）。",
      "",
      "## 选项",
      "",
      "- A. $-2$",
      "- B. $0$",
      "- C. $2$",
      "- D. $4$",
      "",
      "## 答案",
      "",
      "C",
      "",
      "## 解析",
      "",
      "求导 $f'(x)=3x^2-3=0$ 得 $x=\\pm 1$，极大值 $f(-1)=2$。",
    ].join("\n");

    const parsedA = parseQuestionFromMarkdown(structuredNote);
    assert.equal(parsedA.type, "single");
    assert.equal(parsedA.difficulty, 4);
    assert.deepEqual(parsedA.options, ["$-2$", "$0$", "$2$", "$4$"]);
    assert.deepEqual(parsedA.knowledge, ["导数与微分", "洛必达法则"]);
    assert.deepEqual(parsedA.tags, ["模拟题", "易错"]);

    const push1 = await pushMarkdownQuestion(client, structuredNote);
    assert.equal(push1.status, "created");
    assert.equal(push1.questionId, 600);
    assert.equal(mockServer.state.questions.get(600).source, "2026 春季模考");
    assert.deepEqual(mockServer.state.questions.get(600).options, ["$-2$", "$0$", "$2$", "$4$"]);

    // 验证写回 inkmate_question_id 且保留自定义 Frontmatter 字段
    const writtenFm = parseFrontmatter(push1.updatedMarkdown);
    assert.equal(writtenFm.data.inkmate_question_id, 600);
    assert.equal(writtenFm.data.custom_field, "keep_me");
    assert.match(writtenFm.body, /# 题干/);

    // 防重复推送：使用已写回 inkmate_question_id 的笔记再次推送时绝不发 HTTP 请求
    const reqsBefore = mockServer.state.requests.length;
    const pushDuplicate = await pushMarkdownQuestion(client, push1.updatedMarkdown);
    assert.equal(pushDuplicate.status, "already_pushed");
    assert.equal(pushDuplicate.questionId, 600);
    assert.equal(mockServer.state.requests.length, reqsBefore, "已有 inkmate_question_id 时不得再次 POST");

    // 格式 B：简易 --- 分隔格式 + 默认 catalog_id 兜底
    const simpleNote = [
      "---",
      "difficulty: 2",
      "tags: 随手记",
      "---",
      "",
      "计算定积分 $\\int_0^1 x^2 \\, dx$。",
      "",
      "---",
      "",
      "$\\frac{1}{3}$",
      "",
      "---",
      "",
      "原函数为 $\\frac{1}{3}x^3$，代入上下限得 $\\frac{1}{3}$。",
    ].join("\n");

    const push2 = await pushMarkdownQuestion(client, simpleNote, { defaultCatalogId: 12 });
    assert.equal(push2.status, "created");
    assert.equal(push2.questionId, 601);
    const saved2 = mockServer.state.questions.get(601);
    assert.equal(saved2.type, "answer");
    assert.equal(saved2.catalog_id, 12);
    assert.equal(saved2.answer, "$\\frac{1}{3}$");
    assert.match(saved2.analysis, /原函数/);

    // 格式 C：题干末尾内联 A/B/C/D 选项 + --- 分隔答案与解析（自动识别多选题）
    const inlineOptsNote = [
      "---",
      "catalog_id: 12",
      "---",
      "",
      "下列函数中在 $\\mathbb{R}$ 上单调递增的有（ ）。",
      "A. $y=e^x$",
      "B. $y=x^2$",
      "C. $y=x^3$",
      "D. $y=\\cos x$",
      "",
      "---",
      "",
      "AC",
      "",
      "---",
      "",
      "$e^x$ 与 $x^3$ 在 $\\mathbb{R}$ 上严格单调递增。",
    ].join("\n");

    const push3 = await pushMarkdownQuestion(client, inlineOptsNote);
    assert.equal(push3.status, "created");
    const saved3 = mockServer.state.questions.get(push3.questionId);
    assert.equal(saved3.type, "multiple");
    assert.deepEqual(saved3.options, ["$y=e^x$", "$y=x^2$", "$y=x^3$", "$y=\\cos x$"]);
    assert.equal(saved3.answer, "AC");
  } finally {
    await mockServer.close();
  }
});

// =========================================================================
// 6. CommonJS 打包产物 dist/main.js 在模拟 Obsidian Electron 宿主中的端到端加载测试
// =========================================================================

test("Bundled CommonJS dist/main.js loads cleanly in mock Obsidian runtime", async () => {
  const bundlePath = path.resolve(import.meta.dirname, "..", "dist", "main.js");
  const bundleCode = readFileSync(bundlePath, "utf8");

  // 最小化 DOM Stub（用于测试 SettingTab / CodeBlockProcessor / PostProcessor）
  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.attributes = new Map();
      this.className = "";
      this.textContent = "";
      this.type = "";
      this.value = "";
      this.checked = false;
      this.listeners = new Map();
      this.parentNode = null;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(" ");
        },
      };
    }
    set innerHTML(val) {
      if (val === "") {
        this.children = [];
        this.textContent = "";
      }
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    addEventListener(evt, fn) {
      this.listeners.set(evt, fn);
    }
    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children ?? []) {
          if (selector === "a.internal-link" && ch.tagName === "A" && ch.className.includes("internal-link")) {
            out.push(ch);
          }
          visit(ch);
        }
      };
      visit(this);
      return out;
    }
    replaceWith(newNode) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        newNode.parentNode = this.parentNode;
        this.parentNode.children[idx] = newNode;
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
  }

  const mockDoc = {
    createElement(tag) {
      return new MockElement(tag, mockDoc);
    },
  };

  const notices = [];
  const registered = {
    protocolHandlers: new Map(),
    codeBlockProcessors: new Map(),
    postProcessors: [],
    commands: [],
    ribbons: [],
    settingTabs: [],
  };

  class MockPlugin {
    constructor(app, manifest) {
      this.app = app;
      this.manifest = manifest;
      this._data = null;
    }
    async loadData() {
      return this._data;
    }
    async saveData(data) {
      this._data = data;
    }
    addRibbonIcon(icon, title, cb) {
      registered.ribbons.push({ icon, title, cb });
      return mockDoc.createElement("div");
    }
    addStatusBarItem() {
      return mockDoc.createElement("span");
    }
    addCommand(cmd) {
      registered.commands.push(cmd);
      return cmd;
    }
    addSettingTab(tab) {
      registered.settingTabs.push(tab);
    }
    registerObsidianProtocolHandler(action, handler) {
      registered.protocolHandlers.set(action, handler);
    }
    registerMarkdownCodeBlockProcessor(lang, handler) {
      registered.codeBlockProcessors.set(lang, handler);
    }
    registerMarkdownPostProcessor(handler) {
      registered.postProcessors.push(handler);
    }
    load() {}
    unload() {}
  }

  class MockPluginSettingTab {
    constructor(app, plugin) {
      this.app = app;
      this.plugin = plugin;
      this.containerEl = mockDoc.createElement("div");
    }
  }

  class MockModal {
    constructor(app) {
      this.app = app;
      this.contentEl = mockDoc.createElement("div");
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  }

  class MockSetting {
    constructor(containerEl) {
      this.settingEl = mockDoc.createElement("div");
      containerEl.appendChild(this.settingEl);
    }
    setName() {
      return this;
    }
    setDesc() {
      return this;
    }
    addText(cb) {
      const comp = {
        inputEl: mockDoc.createElement("input"),
        setPlaceholder() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      };
      cb(comp);
      return this;
    }
    addDropdown(cb) {
      const comp = {
        selectEl: mockDoc.createElement("select"),
        addOption() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      };
      cb(comp);
      return this;
    }
    addToggle(cb) {
      const comp = {
        setValue() { return this; },
        onChange() { return this; },
      };
      cb(comp);
      return this;
    }
    addButton(cb) {
      const comp = {
        buttonEl: mockDoc.createElement("button"),
        setButtonText() { return this; },
        setCta() { return this; },
        setWarning() { return this; },
        setDisabled() { return this; },
        onClick() { return this; },
      };
      cb(comp);
      return this;
    }
  }

  class MockNotice {
    constructor(msg) {
      notices.push(msg);
    }
  }

  const mockObsidian = {
    Plugin: MockPlugin,
    PluginSettingTab: MockPluginSettingTab,
    Modal: MockModal,
    Setting: MockSetting,
    Notice: MockNotice,
    normalizePath: (p) => p.replace(/\\/g, "/").replace(/\/+/g, "/"),
  };

  // 以 Obsidian Electron 相同的 CommonJS 包装方式加载 dist/main.js
  const cjsModule = { exports: {} };
  const loader = new Function("require", "exports", "module", bundleCode);
  loader(
    (id) => {
      if (id === "obsidian") return mockObsidian;
      throw new Error(`Unexpected require: ${id}`);
    },
    cjsModule.exports,
    cjsModule,
  );

  const PluginClass = cjsModule.exports.default || cjsModule.exports;
  assert.equal(typeof PluginClass, "function");

  const mockServer = await startMockInkmateServer();
  try {
    const mockApp = {
      vault: {
        adapter: {
          async exists() { return false; },
          async read() { return ""; },
          async write() {},
        },
        getAbstractFileByPath() { return null; },
        getMarkdownFiles() { return []; },
        async read() { return ""; },
        async modify() {},
        async create() { return { path: "x.md", name: "x.md", basename: "x", extension: "md" }; },
        async createFolder() {},
      },
      workspace: {
        getActiveFile() { return null; },
        getActiveViewOfType() { return null; },
      },
    };

    const plugin = new PluginClass(mockApp, { id: "inkmate-sync", name: "同砚 Inkmate", version: "0.1.0" });
    plugin._data = {
      ...DEFAULT_SETTINGS,
      connectionMode: "pat",
      baseUrl: mockServer.baseUrl,
      patToken: "tku_runtime_test",
      oauthClientId: "qbk_obsidian_public",
    };

    await plugin.onload();

    // 验证所有核心挂载点均已注册
    assert.ok(registered.protocolHandlers.has("inkmate-callback"));
    assert.ok(registered.codeBlockProcessors.has("inkmate-question"));
    assert.equal(registered.postProcessors.length, 1);
    assert.equal(registered.ribbons.length, 1);
    assert.equal(registered.settingTabs.length, 1);
    assert.ok(registered.commands.some((c) => c.name === "插入同砚题目"));
    assert.ok(registered.commands.some((c) => c.name === "双向同步同砚知识卡片"));
    assert.ok(registered.commands.some((c) => c.name === "将当前笔记作为题目推送至同砚题库"));

    // 设置页渲染无异常
    registered.settingTabs[0].display();
    assert.ok(registered.settingTabs[0].containerEl.children.length > 0);

    // 触发 ```inkmate-question 代码块处理器渲染
    const blockEl = mockDoc.createElement("div");
    await registered.codeBlockProcessors.get("inkmate-question")("id: 501", blockEl, { sourcePath: "demo.md" });
    const container = blockEl.children[0];
    assert.equal(container.className, "inkmate-question-container");
    const cardEl = container.children[0];
    assert.equal(cardEl.className, "inkmate-question-card");
    assert.equal(cardEl.getAttribute("data-question-id"), "501");

    // 触发行内 [[tiku:501]] 后处理器
    const paraEl = mockDoc.createElement("p");
    const linkEl = mockDoc.createElement("a");
    linkEl.className = "internal-link is-unresolved";
    linkEl.setAttribute("data-href", "tiku:501");
    linkEl.textContent = "tiku:501";
    paraEl.appendChild(linkEl);
    registered.postProcessors[0](paraEl, { sourcePath: "demo.md" });
    const inlineWidget = paraEl.children[0];
    assert.equal(inlineWidget.className, "inkmate-inline-tiku-wrapper");
    assert.equal(inlineWidget.getAttribute("data-tiku-id"), "501");

    // 点击行内芯片应异步拉取并展开题卡
    const chipBtn = inlineWidget.children[0];
    assert.equal(chipBtn.className, "inkmate-inline-tiku-chip");
    chipBtn.listeners.get("click")?.({ preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(inlineWidget.children.length, 2);
    assert.equal(inlineWidget.children[1].className, "inkmate-inline-tiku-popover");
    assert.equal(inlineWidget.children[1].children[0].className, "inkmate-question-card");

    // 端到端触发 obsidian://inkmate-callback 协议处理 OAuth2 PKCE 回调
    const login = await plugin.oauthCoordinator.startLogin({
      baseUrl: mockServer.baseUrl,
      clientId: "qbk_obsidian_public",
    });
    await registered.protocolHandlers.get("inkmate-callback")({
      code: "auth_code_ok",
      state: login.state,
    });
    assert.equal(plugin.settings.oauthAccessToken, "oauth_access_token_xyz123");
    assert.ok(notices.some((msg) => msg.includes("OAuth2 授权登录成功")));

    // normalizeSettings 边界测试
    const normalized = normalizeSettings({ connectionMode: "unknown", syncFolder: "/Custom/Folder/", selectedSpaceIds: ["1", -2, 3, 1] });
    assert.equal(normalized.connectionMode, "auto");
    assert.equal(normalized.syncFolder, "Custom/Folder");
    assert.deepEqual(normalized.selectedSpaceIds, [1, 3]);

    plugin.onunload();
  } finally {
    await mockServer.close();
  }
});

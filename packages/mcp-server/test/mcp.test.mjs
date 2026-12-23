import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { InkmateClient } from "@inkmate/sdk";
import { InkmateMcpServer, startHttpServer, startStdioServer } from "../dist/server.js";

const CLI_PATH = path.resolve(import.meta.dirname, "..", "dist", "cli.js");

function createMockInkmateApi(expectedToken = "tku_mock_secret_token_123456") {
  let nextCatalogId = 20;
  let nextQuestionId = 200;
  let nextCardId = 300;

  const spaces = [
    {
      id: 1,
      name: "高中数学空间",
      is_public: false,
      readonly: false,
      domain_profile_key: "math",
      sort: 1,
      created_at: "2026-01-01T00:00:00Z",
    },
    {
      id: 2,
      name: "公开示例空间",
      is_public: true,
      readonly: true,
      domain_profile_key: "chinese",
      sort: 2,
      created_at: "2026-01-02T00:00:00Z",
    },
  ];

  const catalogs = [
    {
      id: 10,
      name: "导数与应用",
      module: "question",
      parent_id: null,
      space_id: 1,
      sort: 1,
      created_at: "2026-01-01T00:00:00Z",
      question_count: 1,
      card_count: 0,
      children: [],
    },
  ];

  const questions = new Map([
    [
      101,
      {
        id: 101,
        catalog_id: 10,
        type: "answer",
        type_label: "解答题",
        numbering_mode: "grouped",
        sub_questions: [],
        difficulty: 3,
        title: "导数极值基础题",
        number: "1",
        year: 2025,
        stem: "已知函数 $f(x) = x^3 - 3x$，求其极值点。",
        options: [],
        answer: "极大值点 $x = -1$，极小值点 $x = 1$",
        analysis: "求导得 $f'(x) = 3x^2 - 3$。",
        analysis_methods: [],
        extra_blocks: { approach: "先求导再判驻点左右符号。" },
        translation: "",
        source: "2025 模拟卷",
        region: "全国",
        tags: ["导数", "极值"],
        knowledge: ["导数与极值"],
        created_at: "2026-01-03T00:00:00Z",
        updated_at: "2026-01-03T00:00:00Z",
      },
    ],
  ]);

  const cards = new Map([
    [
      301,
      {
        id: 301,
        space_id: 1,
        catalog_id: null,
        title: "费马引理",
        kind: "theorem",
        summary: "可导极值点导数为零",
        kp_name: "导数与极值",
        body: "若 $f(x)$ 在 $x_0$ 处可导且取极值，则 $f'(x_0)=0$。",
        revision: 1,
        segment_count: 0,
        segments: [],
        prerequisites: [],
        dependents: [],
      },
    ],
  ]);

  const vocab = new Map([
    [
      "derivative",
      {
        headword: "derivative",
        word: "derivative",
        phonetic_uk: "/dɪˈrɪvətɪv/",
        phonetic_us: "/dɪˈrɪvətɪv/",
        pos: "n.",
        meaning_zh: "导数；派生物",
        collocations: ["first derivative"],
        level_tags: ["考研"],
        context_sentence: "Find the derivative of f(x).",
        ai_note: "源自 derive",
        mastered: false,
        created_at: "2026-01-04T00:00:00Z",
        updated_at: "2026-01-04T00:00:00Z",
        deleted_at: null,
      },
    ],
  ]);

  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token", error_description: "无效令牌" }));
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};

    const sendJson = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };

    if (method === "GET" && url.pathname === "/api/open/v1/me") {
      return sendJson(200, { user: { id: 7, display_name: "同砚测试用户" } });
    }
    if (method === "GET" && url.pathname === "/api/open/v1/spaces") {
      return sendJson(200, { items: spaces, total: spaces.length });
    }
    if (method === "GET" && url.pathname === "/api/open/v1/catalogs") {
      return sendJson(200, {
        module: url.searchParams.get("module") ?? "question",
        space_id: url.searchParams.get("space_id") ? Number(url.searchParams.get("space_id")) : null,
        items: catalogs,
        pinned_catalog_ids: [],
      });
    }
    if (method === "POST" && url.pathname === "/api/open/v1/catalogs") {
      const created = {
        id: ++nextCatalogId,
        name: body.name,
        module: body.module ?? "question",
        parent_id: body.parent_id ?? null,
        space_id: body.space_id,
        sort: 10,
        created_at: "2026-01-05T00:00:00Z",
      };
      return sendJson(201, { catalog: created });
    }
    if (method === "GET" && url.pathname === "/api/open/v1/questions") {
      const keyword = url.searchParams.get("keyword") ?? "";
      const list = [...questions.values()].filter((q) => !keyword || q.stem.includes(keyword) || q.title.includes(keyword));
      return sendJson(200, {
        items: list,
        total: list.length,
        page: Number(url.searchParams.get("page") ?? 1),
        page_size: Number(url.searchParams.get("pageSize") ?? 20),
        total_pages: 1,
      });
    }
    if (method === "POST" && url.pathname === "/api/open/v1/questions") {
      if (body.catalog_id === 9999) {
        return sendJson(403, { error: "readonly_space", error_description: "目标空间为只读空间，无法写入" });
      }
      const created = {
        id: ++nextQuestionId,
        catalog_id: body.catalog_id,
        type: body.type ?? "answer",
        type_label: body.type_label ?? "解答题",
        numbering_mode: body.numbering_mode ?? "grouped",
        sub_questions: body.sub_questions ?? [],
        difficulty: body.difficulty ?? 3,
        title: body.title ?? "",
        number: body.number ?? "",
        year: body.year ?? null,
        stem: body.stem,
        options: body.options ?? [],
        answer: body.answer ?? "",
        analysis: body.analysis ?? "",
        analysis_methods: body.analysis_methods ?? [],
        extra_blocks: body.extra_blocks ?? {},
        translation: body.translation ?? "",
        source: body.source ?? "",
        region: body.region ?? "",
        tags: body.tags ?? [],
        knowledge: body.knowledge ?? [],
        created_at: "2026-01-06T00:00:00Z",
        updated_at: "2026-01-06T00:00:00Z",
      };
      questions.set(created.id, created);
      return sendJson(201, { question: created });
    }
    if (method === "POST" && url.pathname === "/api/open/v1/questions/similar") {
      const items = [...questions.values()].slice(0, body.limit ?? 5);
      return sendJson(200, { items, total: items.length });
    }
    const qMatch = /^\/api\/open\/v1\/questions\/(\d+)$/.exec(url.pathname);
    if (method === "GET" && qMatch) {
      const found = questions.get(Number(qMatch[1]));
      if (!found) return sendJson(404, { error: "not_found" });
      return sendJson(200, { question: found });
    }
    if (method === "GET" && url.pathname === "/api/open/v1/knowledge") {
      const kw = url.searchParams.get("keyword") ?? "";
      const items = [...cards.values()].filter((c) => !kw || c.title.includes(kw) || c.body.includes(kw));
      return sendJson(200, { items, total: items.length, page: 1, page_size: 20 });
    }
    if (method === "POST" && url.pathname === "/api/open/v1/knowledge") {
      const created = {
        id: ++nextCardId,
        space_id: body.space_id ?? 1,
        catalog_id: body.catalog_id ?? null,
        title: body.title,
        kind: body.kind ?? "concept",
        summary: body.summary ?? "",
        kp_name: body.kp_name ?? "",
        body: body.body ?? "",
        revision: 1,
        segment_count: 0,
        segments: [],
        prerequisites: [],
        dependents: [],
      };
      cards.set(created.id, created);
      return sendJson(201, { card: created });
    }
    const kMatch = /^\/api\/open\/v1\/knowledge\/(\d+)$/.exec(url.pathname);
    if (kMatch) {
      const id = Number(kMatch[1]);
      const found = cards.get(id);
      if (!found) return sendJson(404, { error: "not_found" });
      if (method === "GET") return sendJson(200, { card: found });
      if (method === "PATCH") {
        const updated = {
          ...found,
          ...body,
          id,
          revision: found.revision + 1,
        };
        cards.set(id, updated);
        return sendJson(200, { card: updated });
      }
    }
    if (method === "GET" && url.pathname === "/api/open/v1/practice/favorites") {
      const includeQuestions = url.searchParams.get("include_questions") === "1";
      const kind = url.searchParams.get("kind") ?? "wrong";
      return sendJson(200, {
        items: [
          {
            id: 1,
            question_id: 101,
            kind,
            note: "忘记检验驻点两侧导数符号",
            created_at: "2026-01-04T00:00:00Z",
            updated_at: "2026-01-04T00:00:00Z",
            question: includeQuestions ? questions.get(101) : undefined,
          },
        ],
        total: 1,
      });
    }
    if (method === "GET" && url.pathname === "/api/open/v1/practice/vocab") {
      const q = url.searchParams.get("q") ?? "";
      const items = [...vocab.values()].filter((v) => !q || v.headword.includes(q) || v.meaning_zh.includes(q));
      return sendJson(200, { items, total: items.length, server_time: "2026-01-07T00:00:00Z" });
    }
    if (method === "PUT" && url.pathname === "/api/open/v1/practice/vocab") {
      const entry = {
        headword: body.headword,
        word: body.word ?? body.headword,
        phonetic_uk: body.phonetic_uk ?? "",
        phonetic_us: body.phonetic_us ?? "",
        pos: body.pos ?? "",
        meaning_zh: body.meaning_zh,
        collocations: body.collocations ?? [],
        level_tags: body.level_tags ?? [],
        context_sentence: body.context_sentence ?? "",
        ai_note: body.ai_note ?? "",
        mastered: Boolean(body.mastered),
        created_at: "2026-01-06T00:00:00Z",
        updated_at: "2026-01-07T00:00:00Z",
        deleted_at: null,
      };
      vocab.set(entry.headword, entry);
      return sendJson(200, { item: entry });
    }
    if (method === "POST" && url.pathname === "/api/open/v1/export/docx") {
      // 模拟最小 PK ZIP 头（.docx 本质为 ZIP）
      const fakeDocx = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.from(`DOCX:${body.title ?? "untitled"}:${body.question_ids.join(",")}`)]);
      res.writeHead(200, { "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      res.end(fakeDocx);
      return;
    }
    if (method === "POST" && url.pathname === "/api/open/v1/shares") {
      return sendJson(201, {
        share: {
          token: "shr_demo_12345",
          url: "https://inkmate.work/s/shr_demo_12345",
          title: body.title ?? "同砚分享",
          question_ids: body.question_ids,
          expires_at: body.expires_in_days ? "2026-01-14T00:00:00Z" : null,
        },
      });
    }

    return sendJson(404, { error: "not_found", path: url.pathname });
  });

  return {
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      return { baseUrl: `http://127.0.0.1:${port}`, port, token: expectedToken };
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createNdjsonClient(child) {
  let buf = "";
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });

  return {
    request(id, method, params) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for response id=${id} method=${method}`));
        }, 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })}\n`);
    },
  };
}

test("Stdio CLI end-to-end: initialize, tools/list, tools/call (search/create/knowledge/vocab/share/docx), resources & prompts", async () => {
  const api = createMockInkmateApi();
  const { baseUrl, token } = await api.start();
  const tmpDir = mkdtempSync(path.join(tmpdir(), "inkmate-mcp-test-"));

  const child = spawn(process.execPath, [CLI_PATH], {
    env: { ...process.env, INKMATE_BASE_URL: baseUrl, INKMATE_TOKEN: token },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    const rpc = createNdjsonClient(child);

    // 1. initialize + notifications/initialized + ping
    const initRes = await rpc.request(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");
    assert.equal(initRes.result.serverInfo.name, "@inkmate/mcp-server");
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);
    assert.ok(initRes.result.capabilities.prompts);

    rpc.notify("notifications/initialized");
    const pingRes = await rpc.request(2, "ping");
    assert.deepEqual(pingRes.result, {});

    // 2. tools/list — 验证全部 16 项工具、inputSchema 与 readOnlyHint 标注
    const toolsListRes = await rpc.request(3, "tools/list");
    const toolNames = toolsListRes.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 16);
    for (const expected of [
      "inkmate_get_me",
      "inkmate_list_spaces",
      "inkmate_get_catalog_tree",
      "inkmate_create_catalog",
      "inkmate_search_questions",
      "inkmate_get_question",
      "inkmate_find_similar_questions",
      "inkmate_create_question",
      "inkmate_list_knowledge_cards",
      "inkmate_get_knowledge_card",
      "inkmate_upsert_knowledge_card",
      "inkmate_list_favorites",
      "inkmate_list_vocab",
      "inkmate_upsert_vocab",
      "inkmate_export_docx",
      "inkmate_create_share",
    ]) {
      assert.ok(toolNames.includes(expected), `缺少工具 ${expected}`);
    }
    const searchTool = toolsListRes.result.tools.find((t) => t.name === "inkmate_search_questions");
    const createTool = toolsListRes.result.tools.find((t) => t.name === "inkmate_create_question");
    assert.equal(searchTool.annotations.readOnlyHint, true);
    assert.equal(createTool.annotations.readOnlyHint, false);

    // 3. tools/call 业务全链路
    const callTool = async (id, name, args = {}) => {
      const res = await rpc.request(id, "tools/call", { name, arguments: args });
      assert.equal(res.error, undefined, `工具 ${name} 不应返回 JSON-RPC 层错误`);
      return { isError: Boolean(res.result.isError), data: JSON.parse(res.result.content[0].text) };
    };

    const me = await callTool(10, "inkmate_get_me");
    assert.equal(me.isError, false);
    assert.equal(me.data.user.display_name, "同砚测试用户");

    const spaces = await callTool(11, "inkmate_list_spaces");
    assert.equal(spaces.data.total, 2);

    const catTree = await callTool(12, "inkmate_get_catalog_tree", { space_id: 1, module: "question" });
    assert.equal(catTree.data.items[0].name, "导数与应用");

    const newCat = await callTool(13, "inkmate_create_catalog", { space_id: 1, name: "极值压轴" });
    assert.equal(newCat.data.catalog.name, "极值压轴");

    const search = await callTool(14, "inkmate_search_questions", { space_id: 1, keyword: "极值" });
    assert.equal(search.data.total, 1);
    assert.equal(search.data.items[0].id, 101);

    const detail = await callTool(15, "inkmate_get_question", { id: 101 });
    assert.equal(detail.data.question.title, "导数极值基础题");

    const similar = await callTool(16, "inkmate_find_similar_questions", { text: "f(x)=x^3-3x", space_id: 1 });
    assert.equal(similar.data.total, 1);

    const createdQ = await callTool(17, "inkmate_create_question", {
      catalog_id: 10,
      type: "answer",
      stem: "求函数 $g(x)=e^x-x$ 的最小值。",
      answer: "$1$",
      analysis: "$g'(x)=e^x-1$，在 $x=0$ 处取最小值 $1$。",
      extra_blocks: { approach: "直接求导判断单调性。" },
      knowledge: ["导数与最值"],
    });
    assert.equal(createdQ.isError, false);
    assert.equal(createdQ.data.question.id, 201);

    // 只读空间报错应转为 MCP isError: true + 中文错误说明
    const readonlyErr = await callTool(18, "inkmate_create_question", {
      catalog_id: 9999,
      stem: "尝试写入只读空间",
    });
    assert.equal(readonlyErr.isError, true);
    assert.equal(readonlyErr.data.error, "readonly_space");

    // 知识卡片列表、详情、新建与更新
    const cardList = await callTool(19, "inkmate_list_knowledge_cards", { space_id: 1 });
    assert.equal(cardList.data.total, 1);

    const cardGet = await callTool(20, "inkmate_get_knowledge_card", { id: 301 });
    assert.equal(cardGet.data.card.title, "费马引理");

    const cardCreate = await callTool(21, "inkmate_upsert_knowledge_card", {
      space_id: 1,
      title: "洛必达法则",
      kind: "theorem",
      body: "与 [[费马引理]] 一样属于微分中值体系。",
    });
    assert.equal(cardCreate.data.action, "created");
    const createdCardId = cardCreate.data.card.id;

    const cardPatch = await callTool(22, "inkmate_upsert_knowledge_card", {
      id: createdCardId,
      revision: 1,
      summary: "未定式极限求法",
    });
    assert.equal(cardPatch.data.action, "updated");
    assert.equal(cardPatch.data.card.revision, 2);

    // 错题本 + 生词本
    const favs = await callTool(23, "inkmate_list_favorites", { kind: "wrong", include_questions: true });
    assert.equal(favs.data.items[0].question.id, 101);

    const vocabUpsert = await callTool(24, "inkmate_upsert_vocab", {
      headword: "asymptote",
      meaning_zh: "渐近线",
      level_tags: ["竞赛"],
    });
    assert.equal(vocabUpsert.data.item.headword, "asymptote");

    const vocabList = await callTool(25, "inkmate_list_vocab", { q: "渐近线" });
    assert.equal(vocabList.data.items.length, 1);
    assert.equal(vocabList.data.items[0].headword, "asymptote");

    // 分享链接
    const share = await callTool(26, "inkmate_create_share", {
      question_ids: [101, 201],
      title: "导数巩固卷",
      expires_in_days: 7,
    });
    assert.equal(share.data.share.token, "shr_demo_12345");

    // 导出 Word：本地落盘 + base64 摘要双模式
    const outPath = path.join(tmpDir, "exports", "quiz.docx");
    const docxFile = await callTool(27, "inkmate_export_docx", {
      question_ids: [101, 201],
      title: "导数巩固卷",
      with_answer: true,
      output_path: outPath,
    });
    assert.equal(docxFile.data.saved, true);
    assert.equal(existsSync(outPath), true);
    const savedBytes = readFileSync(outPath);
    assert.equal(savedBytes[0], 0x50);
    assert.equal(savedBytes[1], 0x4b);

    const docxBase64 = await callTool(28, "inkmate_export_docx", {
      question_ids: [101],
      title: "单题预览",
    });
    assert.equal(docxBase64.data.saved, false);
    assert.ok(docxBase64.data.docx_base64.length > 8);
    assert.equal(Buffer.from(docxBase64.data.docx_base64, "base64")[0], 0x50);

    // 未知工具名返回 JSON-RPC -32602
    const unknownToolRes = await rpc.request(29, "tools/call", { name: "nonexistent_tool", arguments: {} });
    assert.equal(unknownToolRes.error.code, -32602);

    // 4. resources/list & resources/read
    const resList = await rpc.request(30, "resources/list");
    assert.deepEqual(
      resList.result.resources.map((r) => r.uri),
      ["inkmate://spaces", "inkmate://mistakes", "inkmate://vocab"],
    );

    const spacesRes = await rpc.request(31, "resources/read", { uri: "inkmate://spaces" });
    assert.equal(JSON.parse(spacesRes.result.contents[0].text).total, 2);

    const mistakesRes = await rpc.request(32, "resources/read", { uri: "inkmate://mistakes" });
    assert.equal(JSON.parse(mistakesRes.result.contents[0].text).items[0].question.id, 101);

    const vocabRes = await rpc.request(33, "resources/read", { uri: "inkmate://vocab" });
    assert.equal(JSON.parse(vocabRes.result.contents[0].text).total, 2);

    // 5. prompts/list & prompts/get
    const promptsList = await rpc.request(34, "prompts/list");
    assert.deepEqual(
      promptsList.result.prompts.map((p) => p.name),
      ["create-quiz-from-mistakes", "format-question-to-inkmate"],
    );

    const quizPrompt = await rpc.request(35, "prompts/get", {
      name: "create-quiz-from-mistakes",
      arguments: { topic: "导数极值", count: "3", output_mode: "docx" },
    });
    assert.match(quizPrompt.result.messages[0].content.text, /导数极值/);
    assert.match(quizPrompt.result.messages[0].content.text, /inkmate_export_docx/);

    const formatPrompt = await rpc.request(36, "prompts/get", {
      name: "format-question-to-inkmate",
      arguments: { raw_text: "已知 $x>0$，求 $x+1/x$ 最小值。", subject: "math", catalog_id: "10" },
    });
    assert.match(formatPrompt.result.messages[0].content.text, /inkmate_find_similar_questions/);
    assert.match(formatPrompt.result.messages[0].content.text, /目录 ID：10/);
  } finally {
    child.kill("SIGTERM");
    await api.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stdio transport supports Content-Length framing with multi-byte UTF-8 payloads", async () => {
  const api = createMockInkmateApi();
  const { baseUrl, token } = await api.start();
  const client = new InkmateClient({ baseUrl, token });
  const mcpServer = new InkmateMcpServer({ client });

  const input = new PassThrough();
  const output = new PassThrough();
  const stdio = startStdioServer(mcpServer, { input, output });

  try {
    const reqObj = {
      jsonrpc: "2.0",
      id: "cl-1",
      method: "tools/call",
      params: { name: "inkmate_search_questions", arguments: { keyword: "极值" } },
    };
    const body = JSON.stringify(reqObj);
    const frame = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;

    const chunks = [];
    const done = new Promise((resolve) => {
      output.on("data", (chunk) => {
        chunks.push(chunk);
        const all = Buffer.concat(chunks);
        const sep = all.indexOf("\r\n\r\n");
        if (sep !== -1) {
          const header = all.subarray(0, sep).toString("ascii");
          const match = /Content-Length:\s*(\d+)/i.exec(header);
          if (match) {
            const len = Number(match[1]);
            if (all.length >= sep + 4 + len) {
              resolve(JSON.parse(all.subarray(sep + 4, sep + 4 + len).toString("utf8")));
            }
          }
        }
      });
    });

    // 故意按字节分片写入，测试半包重组
    const buf = Buffer.from(frame, "utf8");
    input.write(buf.subarray(0, 15));
    input.write(buf.subarray(15, 42));
    input.write(buf.subarray(42));

    const resp = await done;
    assert.equal(resp.id, "cl-1");
    assert.equal(JSON.parse(resp.result.content[0].text).items[0].id, 101);
  } finally {
    stdio.close();
    await api.close();
  }
});

test("CLI auto-discovers Electron desktop local-bridge.json without PAT env vars", async () => {
  const bridgeToken = "desk_bridge_token_abcdef1234567890";
  const api = createMockInkmateApi(bridgeToken);
  const { baseUrl, port } = await api.start();
  const tmpDir = mkdtempSync(path.join(tmpdir(), "inkmate-mcp-bridge-"));
  const bridgeFile = path.join(tmpDir, "local-bridge.json");
  writeFileSync(
    bridgeFile,
    JSON.stringify({
      version: 1,
      pid: process.pid,
      port,
      api_base: baseUrl,
      token: bridgeToken,
      started_at: new Date().toISOString(),
    }),
    "utf8",
  );

  const env = { ...process.env, INKMATE_BRIDGE_FILE: bridgeFile };
  delete env.INKMATE_BASE_URL;
  delete env.INKMATE_TOKEN;

  const child = spawn(process.execPath, [CLI_PATH], { env, stdio: ["pipe", "pipe", "pipe"] });
  try {
    const rpc = createNdjsonClient(child);
    const res = await rpc.request(1, "tools/call", { name: "inkmate_get_me", arguments: {} });
    assert.equal(res.result.isError, undefined);
    assert.equal(JSON.parse(res.result.content[0].text).user.id, 7);
  } finally {
    child.kill("SIGTERM");
    await api.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Streamable HTTP transport (POST /mcp): initialize, session header, 202 notification, tools, resources, prompts & batch", async () => {
  const api = createMockInkmateApi();
  const { baseUrl, token } = await api.start();
  const client = new InkmateClient({ baseUrl, token });
  const mcpServer = new InkmateMcpServer({ client });
  const started = await startHttpServer(mcpServer, { host: "127.0.0.1", port: 0 });

  try {
    // Health check
    const healthRes = await fetch(`http://127.0.0.1:${started.port}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.endpoint, "/mcp");

    // CORS preflight
    const optRes = await fetch(started.url, { method: "OPTIONS" });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

    // GET /mcp returns 405 per Streamable HTTP spec
    const getRes = await fetch(started.url, { method: "GET" });
    assert.equal(getRes.status, 405);

    // POST /mcp initialize
    const initRes = await fetch(started.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId && sessionId.length > 10);
    const initJson = await initRes.json();
    assert.equal(initJson.result.protocolVersion, "2024-11-05");

    // Notification returns 202 Accepted
    const notifRes = await fetch(started.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifRes.status, 202);

    // JSON-RPC Batch: tools/call + resources/read + prompts/get
    const batchRes = await fetch(started.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": sessionId },
      body: JSON.stringify([
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "inkmate_create_share", arguments: { question_ids: [101], title: "HTTP分享" } },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: "inkmate://spaces" },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "prompts/get",
          params: { name: "create-quiz-from-mistakes", arguments: { topic: "函数" } },
        },
      ]),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.length, 3);
    assert.equal(JSON.parse(batchJson[0].result.content[0].text).share.token, "shr_demo_12345");
    assert.equal(JSON.parse(batchJson[1].result.contents[0].text).total, 2);
    assert.match(batchJson[2].result.messages[0].content.text, /函数/);

    // DELETE session
    const delRes = await fetch(started.url, {
      method: "DELETE",
      headers: { "Mcp-Session-Id": sessionId },
    });
    assert.equal(delRes.status, 204);
  } finally {
    await started.close();
    await api.close();
  }
});

test("CLI --http mode boots Streamable HTTP server and serves POST /mcp", async () => {
  const api = createMockInkmateApi();
  const { baseUrl, token } = await api.start();

  const child = spawn(process.execPath, [CLI_PATH, "--http", "0"], {
    env: { ...process.env, INKMATE_BASE_URL: baseUrl, INKMATE_TOKEN: token },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const mcpUrl = await new Promise((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for HTTP server URL; stderr=${stderrBuf}`)), 5000);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk;
        const match = /(http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(stderrBuf);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}); stderr=${stderrBuf}`));
      });
    });

    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "inkmate_get_me", arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(JSON.parse(body.result.content[0].text).user.display_name, "同砚测试用户");
  } finally {
    child.kill("SIGTERM");
    await api.close();
  }
});

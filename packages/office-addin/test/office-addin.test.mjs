import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import {
  InkmateApiError,
  InkmateOfficeClient,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  generatePkcePair,
  parseAuthorizationCallback,
  parseDesktopBridgeJson,
} from "../src/shared/client.js";
import { extractTextFromOoxml, parseQuestionFromSelection } from "../src/shared/reverse-parser.js";
import {
  detectHost,
  getSelectedContent,
  getSelectedQuestionText,
  insertQuestionOoxml,
} from "../src/adapters/host-bridge.js";
import { createAddinServer } from "../scripts/dev-server.mjs";

const PKG_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * 零依赖 XML 结构校验器：验证 XML 声明、注释、标签配对闭合及唯一根节点。
 */
function assertWellFormedXml(xml, label) {
  const cleaned = xml
    .replace(/^\uFEFF/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  assert.match(cleaned, /^<\?xml\s+version="1\.0"[^?]*\?>/, `${label} 应包含标准 XML 声明`);
  const withoutPi = cleaned.replace(/<\?[\s\S]*?\?>/g, "").trim();

  const stack = [];
  let rootCount = 0;
  const tagRe = /<\/?([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let cursor = 0;
  let m;
  while ((m = tagRe.exec(withoutPi)) !== null) {
    const textBetween = withoutPi.slice(cursor, m.index);
    assert.ok(!textBetween.includes("<"), `${label} 含非法未闭合尖括号: ${textBetween.slice(0, 40)}`);
    cursor = tagRe.lastIndex;

    const full = m[0];
    const tagName = m[1];
    const selfClosing = m[3] === "/";

    if (full.startsWith("</")) {
      const top = stack.pop();
      assert.equal(top, tagName, `${label} 结束标签 </${tagName}> 与 <${top}> 不匹配`);
    } else if (selfClosing) {
      if (stack.length === 0) rootCount += 1;
    } else {
      if (stack.length === 0) rootCount += 1;
      stack.push(tagName);
    }
  }
  assert.equal(stack.length, 0, `${label} 存在未闭合标签: ${stack.join(", ")}`);
  assert.equal(rootCount, 1, `${label} 必须有且仅有一个根节点`);
}

// ============================================================================
// 1. XML Manifests 与 dist/ 构建产物校验
// ============================================================================

test("XML Manifests（Word Office.js 与 WPS JS Add-in）结构合法且资源引用一致", () => {
  const wordManifestPath = path.join(PKG_ROOT, "manifests", "word-manifest.xml");
  const wpsRibbonPath = path.join(PKG_ROOT, "manifests", "wps-addon", "ribbon.xml");
  const wpsPluginsPath = path.join(PKG_ROOT, "manifests", "wps-addon", "jsplugins.xml");
  const wpsMainPath = path.join(PKG_ROOT, "manifests", "wps-addon", "main.js");

  const wordXml = readFileSync(wordManifestPath, "utf8");
  const ribbonXml = readFileSync(wpsRibbonPath, "utf8");
  const pluginsXml = readFileSync(wpsPluginsPath, "utf8");
  const wpsMainJs = readFileSync(wpsMainPath, "utf8");

  assertWellFormedXml(wordXml, "word-manifest.xml");
  assertWellFormedXml(ribbonXml, "wps-addon/ribbon.xml");
  assertWellFormedXml(pluginsXml, "wps-addon/jsplugins.xml");

  // 校验 Word Manifest 关键契约
  assert.match(wordXml, /xsi:type="TaskPaneApp"/);
  assert.match(wordXml, /<Id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}<\/Id>/i);
  assert.match(wordXml, /<Host\s+Name="Document"\s*\/>/);
  assert.match(wordXml, /<Permissions>ReadWriteDocument<\/Permissions>/);
  assert.match(wordXml, /VersionOverridesV1_0/);
  assert.match(wordXml, /xsi:type="ShowTaskpane"/);
  assert.match(wordXml, /taskpane\/index\.html/);

  // 校验所有 resid 引用均在 <Resources> 中有对应 id 定义
  const definedIds = new Set([...wordXml.matchAll(/<bt:(?:Image|Url|String)\s+id="([^"]+)"/g)].map((m) => m[1]));
  const referencedResids = [...wordXml.matchAll(/resid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(referencedResids.length > 0, "word-manifest.xml 应包含 resid 资源引用");
  for (const resid of referencedResids) {
    assert.ok(definedIds.has(resid), `word-manifest.xml 引用了未定义的资源 ID: ${resid}`);
  }

  // 校验 WPS ribbon.xml 回调全部在 main.js 中定义
  assert.match(ribbonXml, /onLoad="OnAddinLoad"/);
  for (const cb of ["OnAddinLoad", "OnOpenTaskpane", "OnReverseImport", "OnOpenSettings", "GetImage"]) {
    assert.ok(ribbonXml.includes(cb), `ribbon.xml 应包含回调 ${cb}`);
    assert.ok(wpsMainJs.includes(`globalScope.${cb} = ${cb}`), `wps-addon/main.js 应导出全局回调 ${cb}`);
  }

  // 校验 jsplugins.xml 声明
  assert.match(pluginsXml, /type="wps"/);
  assert.match(pluginsXml, /enable="enable"/);
  assert.match(pluginsXml, /wps-addon\//);

  // 校验 WPS main.js 能够创建并指向同一套 taskpane/index.html
  const createdPanes = [];
  const storageMap = new Map();
  const sandbox = {
    URL,
    location: { href: "http://127.0.0.1:38443/wps-addon/index.html" },
    Application: {
      Enum: { msoCTPDockPositionRight: 2 },
      PluginStorage: {
        getItem: (k) => storageMap.get(k) ?? null,
        setItem: (k, v) => storageMap.set(k, v),
      },
      CreateTaskPane: (url) => {
        const pane = { ID: "tp-1", url, Visible: false, DockPosition: 0, Width: 0, Navigate(next) { this.url = next; } };
        createdPanes.push(pane);
        return pane;
      },
      GetTaskPane: (id) => createdPanes.find((p) => p.ID === id) || null,
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(wpsMainJs, sandbox);
  sandbox.OnOpenTaskpane();
  assert.equal(createdPanes.length, 1);
  assert.equal(createdPanes[0].url, "http://127.0.0.1:38443/taskpane/index.html?host=wps&tab=search");
  assert.equal(createdPanes[0].Visible, true);

  sandbox.OnReverseImport();
  assert.equal(createdPanes[0].url, "http://127.0.0.1:38443/taskpane/index.html?host=wps&tab=reverse");
});

test("dist/ 构建产物完整性检查（需在 npm run build 后运行）", () => {
  const expectedFiles = [
    "dist/word-manifest.xml",
    "dist/taskpane/index.html",
    "dist/taskpane/taskpane.css",
    "dist/taskpane/taskpane.js",
    "dist/taskpane/shared/client.js",
    "dist/taskpane/shared/reverse-parser.js",
    "dist/taskpane/adapters/host-bridge.js",
    "dist/taskpane/adapters/wps-adapter.js",
    "dist/taskpane/assets/icon-32.png",
    "dist/taskpane/assets/icon-64.png",
    "dist/wps-addon/ribbon.xml",
    "dist/wps-addon/jsplugins.xml",
    "dist/wps-addon/main.js",
    "dist/wps-addon/index.html",
  ];
  for (const rel of expectedFiles) {
    const abs = path.join(PKG_ROOT, rel);
    assert.ok(existsSync(abs), `缺少构建产物：${rel}`);
  }
  assertWellFormedXml(readFileSync(path.join(PKG_ROOT, "dist/word-manifest.xml"), "utf8"), "dist/word-manifest.xml");
  assertWellFormedXml(readFileSync(path.join(PKG_ROOT, "dist/wps-addon/ribbon.xml"), "utf8"), "dist/wps-addon/ribbon.xml");
  assertWellFormedXml(readFileSync(path.join(PKG_ROOT, "dist/wps-addon/jsplugins.xml"), "utf8"), "dist/wps-addon/jsplugins.xml");

  // 验证 PNG 魔数头
  const pngHeader = readFileSync(path.join(PKG_ROOT, "dist/taskpane/assets/icon-32.png")).subarray(0, 4);
  assert.deepEqual([...pngHeader], [0x89, 0x50, 0x4e, 0x47]);

  // 验证 dist/taskpane/taskpane.js 已将导入重写为自包含相对路径
  const distTaskpaneJs = readFileSync(path.join(PKG_ROOT, "dist/taskpane/taskpane.js"), "utf8");
  assert.ok(distTaskpaneJs.includes('from "./shared/client.js"'));
  assert.ok(distTaskpaneJs.includes('from "./adapters/host-bridge.js"'));
});

// ============================================================================
// 2. 反向题目解析器（单选 / 多选 / A–G / 填空 / 主观题 / OOXML+OMML）
// ============================================================================

test("reverse-parser：单选题（多行选项与行内横排选项）", () => {
  const singleText = `
1. 已知集合 $A=\\{1,2\\}$，集合 $B=\\{2,3\\}$，则 $A\\cap B=$（  ）
A. $\\{1\\}$
B. $\\{2\\}$
C. $\\{3\\}$
D. $\\{1,2,3\\}$
【答案】B
【解析】交集取两集合共有元素，故为 $\\{2\\}$。
  `;
  const parsed = parseQuestionFromSelection(singleText);
  assert.equal(parsed.type, "single");
  assert.equal(parsed.number, "1");
  assert.match(parsed.stem, /已知集合/);
  assert.deepEqual(parsed.options, ["$\\{1\\}$", "$\\{2\\}$", "$\\{3\\}$", "$\\{1,2,3\\}$"]);
  assert.equal(parsed.answer, "B");
  assert.match(parsed.analysis, /交集取两集合共有元素/);

  // 横排四列选项
  const inlineText = `
2. 若 $2x = 6$，则 $x =$（ ）
A. 1    B. 2    C. 3    D. 4
答案：C  解析：两边同除以 2 得 $x=3$。
  `;
  const parsedInline = parseQuestionFromSelection(inlineText);
  assert.equal(parsedInline.type, "single");
  assert.deepEqual(parsedInline.options, ["1", "2", "3", "4"]);
  assert.equal(parsedInline.answer, "C");
  assert.match(parsedInline.analysis, /两边同除以 2/);
});

test("reverse-parser：多选题与 A–G 七选项解析", () => {
  const multiText = `
5. 下列函数在 $(0,+\\infty)$ 上单调递增的有（ ）
A. $y=x$
B. $y=-x$
C. $y=e^x$
D. $y=\\ln x$
参考答案：A、C、D
解析：一次函数斜率为正、指数与对数函数均单调递增。
  `;
  const multi = parseQuestionFromSelection(multiText);
  assert.equal(multi.type, "multiple");
  assert.equal(multi.options.length, 4);
  assert.equal(multi.answer, "ACD");
  assert.match(multi.analysis, /单调递增/);

  const sevenChoices = `
【多选题】从下列 A–G 选项中选出正确的句子：
A. Option Alpha
B. Option Beta
C. Option Gamma
D. Option Delta
E. Option Epsilon
F. Option Zeta
G. Option Eta
答案：B, E, G
  `;
  const parsedAG = parseQuestionFromSelection(sevenChoices);
  assert.equal(parsedAG.type, "multiple");
  assert.equal(parsedAG.options.length, 7);
  assert.equal(parsedAG.options[0], "Option Alpha");
  assert.equal(parsedAG.options[6], "Option Eta");
  assert.equal(parsedAG.answer, "BEG");
});

test("reverse-parser：填空题与主观解答题（含年份来源、答案与解析）", () => {
  const blankText = `
13. 已知函数 $f(x)=x^2$，则 $f'(2)=$ ______。
参考答案：4
详解：求导得 $f'(x)=2x$，代入 $x=2$ 得 $4$。
  `;
  const blank = parseQuestionFromSelection(blankText);
  assert.equal(blank.type, "blank");
  assert.equal(blank.options.length, 0);
  assert.equal(blank.answer, "4");
  assert.match(blank.analysis, /f'\(x\)=2x/);

  const subjectiveText = `
19. (2025·新课标Ⅰ卷) 已知函数 $f(x)=x^3-3x$，求其在 $[-2,2]$ 上的最大值与最小值。
【答案】最大值为 $2$，最小值为 $-2$。
【解析】求导得 $f'(x)=3x^2-3=3(x-1)(x+1)$，比较端点与极值点函数值即可。
  `;
  const subj = parseQuestionFromSelection(subjectiveText);
  assert.equal(subj.type, "answer");
  assert.equal(subj.number, "19");
  assert.equal(subj.source, "2025·新课标Ⅰ卷");
  assert.equal(subj.options.length, 0);
  assert.match(subj.stem, /求其在/);
  assert.match(subj.answer, /最大值为 \$2\$/);
  assert.match(subj.analysis, /3x\^2-3/);
});

test("reverse-parser：解析 Word/WPS OOXML 段落与原生 OMML 公式", () => {
  const sampleOoxml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pkg:package xmlns:pkg="http://schemas.microsoft.com/office/2006/xmlPackage">
  <pkg:part pkg:name="/word/document.xml" pkg:contentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml">
    <pkg:xmlData>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
        <w:body>
          <w:p>
            <w:r><w:t>1. 计算 </w:t></w:r>
            <m:oMath>
              <m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>
              <m:r><m:t>+</m:t></m:r>
              <m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>
            </m:oMath>
            <w:r><w:t> 在 x=2 处的值为 ______。</w:t></w:r>
          </w:p>
          <w:p><w:r><w:t>【答案】</w:t></w:r><m:oMath><m:f><m:num><m:r><m:t>9</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></w:p>
          <w:p><w:r><w:t>【解析】代入计算即可。</w:t></w:r></w:p>
        </w:body>
      </w:document>
    </pkg:xmlData>
  </pkg:part>
</pkg:package>`;

  const text = extractTextFromOoxml(sampleOoxml);
  assert.ok(text.includes("$\\frac{1}{2}+x^{2}$"));
  assert.ok(text.includes("$\\frac{9}{2}$"));

  const draft = parseQuestionFromSelection({ text: "纯文本占位", ooxml: sampleOoxml });
  assert.equal(draft.type, "blank");
  assert.ok(draft.stem.includes("\\frac{1}{2}+x^{2}"));
  assert.equal(draft.answer, "$\\frac{9}{2}$");
  assert.equal(draft.analysis, "代入计算即可。");
});

// ============================================================================
// 3. 宿主桥接路由测试（Mock Word.run / Mock WPS / 浏览器独立预览）
// ============================================================================

test("host-bridge：Microsoft Word (Office.js) 路由、insertOoxml 与选区读取", async () => {
  const calls = [];
  const mockWordWin = {
    Word: {
      run: async (cb) => {
        const selection = {
          text: "1. 已知 $a=1$，求 $a+1$。\n【答案】2",
          insertOoxml(ooxml, loc) {
            calls.push({ op: "insertOoxml", ooxml, loc });
          },
          load(prop) {
            calls.push({ op: "load", prop });
          },
          getOoxml() {
            return { value: "<pkg:package><w:p><w:r><w:t>1. 测试题</w:t></w:r></w:p></pkg:package>" };
          },
        };
        const context = {
          document: { getSelection: () => selection },
          sync: async () => {
            calls.push({ op: "sync" });
          },
        };
        return cb(context);
      },
    },
  };

  const info = detectHost(mockWordWin);
  assert.equal(info.host, "word");
  assert.equal(info.capabilities.nativeOoxml, true);

  const ins = await insertQuestionOoxml(
    { ooxml: "<pkg:package><m:oMath/></pkg:package>", file_name: "demo.docx", warnings: [] },
    { win: mockWordWin },
  );
  assert.equal(ins.ok, true);
  assert.equal(ins.host, "word");
  assert.equal(ins.method, "insertOoxml");
  assert.equal(calls[0].op, "insertOoxml");
  assert.equal(calls[0].loc, "Replace");
  assert.equal(calls[1].op, "sync");

  const selText = await getSelectedQuestionText({ win: mockWordWin });
  assert.match(selText, /已知 \$a=1\$/);

  const selContent = await getSelectedContent({ win: mockWordWin });
  assert.equal(selContent.host, "word");
  assert.ok(selContent.ooxml.includes("<pkg:package>"));
});

test("host-bridge：WPS Office 原生 InsertXML、HTML 降级、DOCX 下载兜底与选区读取", async () => {
  // 场景 A：原生 InsertXML 成功
  let insertedXml = "";
  const mockWpsNative = {
    wps: {
      WpsApplication: () => ({
        Selection: {
          Text: "1. WPS 选中题目\rA. 甲\rB. 乙\r答案：A\r",
          WordOpenXML: "",
          InsertXML(xml) {
            insertedXml = xml;
          },
        },
      }),
    },
  };

  assert.equal(detectHost(mockWpsNative).host, "wps");
  assert.equal(detectHost(mockWpsNative).capabilities.nativeOoxml, true);

  const resNative = await insertQuestionOoxml(
    { ooxml: "<pkg:package><m:oMath/></pkg:package>", docx_base64: Buffer.from("PK\x03\x04").toString("base64") },
    { win: mockWpsNative },
  );
  assert.equal(resNative.host, "wps");
  assert.equal(resNative.method, "wps_insert_xml");
  assert.ok(insertedXml.includes("<m:oMath/>"));

  const wpsText = await getSelectedQuestionText({ win: mockWpsNative });
  assert.ok(wpsText.includes("1. WPS 选中题目\nA. 甲"));

  // 场景 B：InsertXML 失败时自动降级到 InsertHtml
  let insertedHtml = "";
  const mockWpsHtmlFallback = {
    Application: {
      Selection: {
        InsertXML() {
          throw new Error("unsupported in legacy WPS");
        },
        InsertHtml(html) {
          insertedHtml = html;
        },
      },
    },
  };
  const resHtml = await insertQuestionOoxml(
    {
      ooxml: "<pkg:package><w:p><w:r><w:t>题目段落</w:t></w:r></w:p></pkg:package>",
      docx_base64: Buffer.from("PK\x03\x04").toString("base64"),
    },
    { win: mockWpsHtmlFallback },
  );
  assert.equal(resHtml.host, "wps");
  assert.equal(resHtml.method, "wps_html_fallback");
  assert.equal(insertedHtml, "<p>题目段落</p>");
  assert.ok(resHtml.warnings.length >= 1);

  // 场景 C：无 InsertXML/InsertHtml 时自动兜底 .docx 下载
  const mockWpsDocxFallback = { Application: { Selection: {} } };
  const resDocx = await insertQuestionOoxml(
    {
      ooxml: "<pkg:package/>",
      docx_base64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64"),
      file_name: "导数练习.docx",
    },
    { win: mockWpsDocxFallback },
  );
  assert.equal(resDocx.host, "wps");
  assert.equal(resDocx.method, "wps_docx_download_fallback");
  assert.equal(resDocx.byteLength, 4);
});

test("host-bridge：独立浏览器预览降级", async () => {
  const mockBrowser = {
    getSelection: () => ({ toString: () => "浏览器选中题干文本" }),
  };
  assert.equal(detectHost(mockBrowser).host, "browser");
  const text = await getSelectedQuestionText({ win: mockBrowser });
  assert.equal(text, "浏览器选中题干文本");

  const outcome = await insertQuestionOoxml(
    {
      ooxml: "<pkg:package><w:p/></pkg:package>",
      docx_base64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64"),
      file_name: "preview.docx",
    },
    { win: mockBrowser },
  );
  assert.equal(outcome.ok, true);
  assert.equal(outcome.host, "browser");
  assert.equal(outcome.byteLength, 4);
});

// ============================================================================
// 4. 端到端 Mock Open API v1 流程（搜题 -> OOXML 插题 -> 反向查重入库 -> PKCE）
// ============================================================================

test("Mock Open API v1 全链路：空间/常用目录/搜题/OOXML 插题/反向入库与 PKCE 换令牌", async () => {
  const receivedRequests = [];
  const sampleFlatOpc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<pkg:package xmlns:pkg="http://schemas.microsoft.com/office/2006/xmlPackage">
  <pkg:part pkg:name="/word/document.xml" pkg:contentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml">
    <pkg:xmlData>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
        <w:body><w:p><w:r><w:t>1. 求极限 </w:t></w:r><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p></w:body>
      </w:document>
    </pkg:xmlData>
  </pkg:part>
</pkg:package>`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    receivedRequests.push({ method: req.method, path: url.pathname, query: url.search, body: rawBody });

    if (url.pathname === "/api/oauth/token") {
      const form = new URLSearchParams(rawBody);
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("client_id"), "qbk_public_office");
      assert.ok(form.get("code_verifier"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "tku_from_pkce", expires_in: 3600, scope: "questions:read papers:export" }));
      return;
    }

    if (req.headers.authorization !== "Bearer tku_valid" && req.headers.authorization !== "Bearer tku_from_pkce") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token", error_description: "令牌无效" }));
      return;
    }

    if (url.pathname === "/api/open/v1/me") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ user: { id: 7, display_name: "王老师" } }));
      return;
    }

    if (url.pathname === "/api/open/v1/spaces") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: [{ id: 10, name: "高中数学", is_public: false, readonly: false }],
          total: 1,
        }),
      );
      return;
    }

    if (url.pathname === "/api/open/v1/catalogs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          module: "question",
          space_id: 10,
          pinned_catalog_ids: [101],
          items: [{ id: 101, name: "导数压轴", question_count: 12, children: [] }],
        }),
      );
      return;
    }

    if (url.pathname === "/api/open/v1/questions" && req.method === "GET") {
      assert.equal(url.searchParams.get("space_id"), "10");
      assert.equal(url.searchParams.get("catalog_id"), "101");
      assert.equal(url.searchParams.get("keyword"), "极值");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            {
              id: 501,
              type: "answer",
              difficulty: 4,
              stem: "已知函数 $f(x)=x^3-3x$，求极值。",
              options: [],
              answer: "极大值 2，极小值 -2",
            },
          ],
          total: 1,
          page: 1,
          page_size: 15,
          total_pages: 1,
        }),
      );
      return;
    }

    if (url.pathname === "/api/open/v1/export/ooxml" && req.method === "POST") {
      const payload = JSON.parse(rawBody);
      assert.deepEqual(payload.question_ids, [501]);
      assert.equal(payload.with_answer, true);
      assert.equal(payload.allow_missing_assets, true);
      assert.equal(payload.include_docx_base64, true);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ooxml: sampleFlatOpc,
          docx_base64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64"),
          file_name: "导数专题.docx",
          warnings: [{ message: "图片 img-9 缺失已按设置跳过" }],
        }),
      );
      return;
    }

    if (url.pathname === "/api/open/v1/export/docx" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      return;
    }

    if (url.pathname === "/api/open/v1/questions/similar" && req.method === "POST") {
      const payload = JSON.parse(rawBody);
      assert.ok(payload.text.includes("极值"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: 501, type: "answer", stem: "已知函数 $f(x)=x^3-3x$，求极值。" }], total: 1 }));
      return;
    }

    if (url.pathname === "/api/open/v1/questions" && req.method === "POST") {
      const payload = JSON.parse(rawBody);
      assert.equal(payload.catalog_id, 101);
      assert.equal(payload.type, "single");
      assert.deepEqual(payload.options, ["1", "2", "3", "4"]);
      assert.equal(payload.answer, "B");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ question: { id: 888, ...payload } }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1) PKCE 公开授权流程
    const pkce = await generatePkcePair();
    const authUrl = buildAuthorizeUrl({
      baseUrl,
      clientId: "qbk_public_office",
      redirectUri: "https://127.0.0.1:38443/taskpane/index.html",
      codeChallenge: pkce.challenge,
      state: pkce.state,
    });
    assert.ok(authUrl.includes("code_challenge_method=S256"));
    const cb = parseAuthorizationCallback(`https://127.0.0.1:38443/taskpane/index.html?code=authcode_123&state=${pkce.state}`);
    assert.equal(cb.code, "authcode_123");
    assert.equal(cb.state, pkce.state);

    const tokenRes = await exchangeAuthorizationCode({
      baseUrl,
      clientId: "qbk_public_office",
      code: cb.code,
      redirectUri: "https://127.0.0.1:38443/taskpane/index.html",
      codeVerifier: pkce.verifier,
    });
    assert.equal(tokenRes.access_token, "tku_from_pkce");

    // 2) Open API 搜索 + OOXML 导出 + 写入 Mock Word 与 Mock WPS
    const client = new InkmateOfficeClient({ baseUrl, token: tokenRes.access_token });
    const me = await client.getMe();
    assert.equal(me.user.display_name, "王老师");

    const spaces = await client.listSpaces();
    assert.equal(spaces.items[0].id, 10);

    const catalogs = await client.getCatalogTree({ space_id: 10 });
    assert.deepEqual(catalogs.pinned_catalog_ids, [101]);

    const qs = await client.listQuestions({ space_id: 10, catalog_id: 101, keyword: "极值", type: "answer", difficulty: 4 });
    assert.equal(qs.items[0].id, 501);

    const exported = await client.exportOoxml({
      question_ids: [501],
      title: "导数专题",
      with_answer: true,
      allow_missing_assets: true,
      include_docx_base64: true,
    });
    assert.ok(exported.ooxml.includes("<m:oMath>"));
    assert.equal(exported.warnings.length, 1);

    let wordInserted = "";
    const mockWord = {
      Word: {
        run: async (fn) =>
          fn({
            document: {
              getSelection: () => ({
                insertOoxml: (xml) => {
                  wordInserted = xml;
                },
              }),
            },
            sync: async () => {},
          }),
      },
    };
    const wordOut = await insertQuestionOoxml(exported, { win: mockWord });
    assert.equal(wordOut.host, "word");
    assert.ok(wordInserted.includes("<m:oMath>"));

    const docxBytes = await client.exportDocx({ question_ids: [501] });
    assert.equal(docxBytes[0], 0x50);
    assert.equal(docxBytes[1], 0x4b);

    // 3) 反向查重与入库
    const similar = await client.findSimilarQuestions({ text: "已知函数求极值", space_id: 10 });
    assert.equal(similar.total, 1);

    const draft = parseQuestionFromSelection("3. 下列哪个数等于 2？\nA. 1\nB. 2\nC. 3\nD. 4\n【答案】B\n【解析】显然为 2。");
    const created = await client.createQuestion({
      catalog_id: 101,
      type: draft.type,
      stem: draft.stem,
      options: draft.options,
      answer: draft.answer,
      analysis: draft.analysis,
    });
    assert.equal(created.question.id, 888);

    // 4) 错误处理
    client.setToken("tku_expired");
    await assert.rejects(
      () => client.listSpaces(),
      (err) => err instanceof InkmateApiError && err.status === 401 && err.code === "invalid_token",
    );
  } finally {
    server.close();
  }
});

test("本地侧载服务器 dev-server：静态文件分发与桌面端 local-bridge.json 回环探测", async () => {
  const bridgeDir = mkdtempSync(path.join(tmpdir(), "inkmate-office-bridge-"));
  const bridgeFile = path.join(bridgeDir, "local-bridge.json");
  writeFileSync(
    bridgeFile,
    JSON.stringify({
      version: 1,
      pid: 4321,
      port: 17890,
      api_base: "http://127.0.0.1:17890",
      token: "desktop_bridge_secret_token_9999",
      started_at: "2026-12-23T00:00:00.000Z",
    }),
  );

  const server = createAddinServer({
    distDir: path.join(PKG_ROOT, "dist"),
    bridgeFile,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/taskpane/index.html`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /同砚题库/);

    const wpsRes = await fetch(`http://127.0.0.1:${port}/wps-addon/ribbon.xml`);
    assert.equal(wpsRes.status, 200);
    assert.match(await wpsRes.text(), /inkmateWpsTab/);

    const bridgeJson = await fetch(`http://127.0.0.1:${port}/__inkmate/desktop-bridge`).then((r) => r.json());
    const validated = parseDesktopBridgeJson(bridgeJson);
    assert.equal(validated.port, 17890);
    assert.equal(validated.api_base, "http://127.0.0.1:17890");
  } finally {
    server.close();
    rmSync(bridgeDir, { recursive: true, force: true });
  }
});

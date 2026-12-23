import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { InkmateApiError, InkmateClient, buildAuthorizeUrl, generatePkcePair } from "../dist/index.js";
import { discoverDesktopBridge, resolveInkmateConnectionFromEnv } from "../dist/desktop-bridge.js";

test("PKCE S256 pair and authorize URL generation", async () => {
  const pkce = await generatePkcePair();
  assert.ok(pkce.verifier.length >= 43);
  assert.ok(pkce.challenge.length >= 43);
  assert.notEqual(pkce.verifier, pkce.challenge);
  const url = new URL(
    buildAuthorizeUrl({
      baseUrl: "https://inkmate.work/",
      clientId: "qbk_demo",
      redirectUri: "http://127.0.0.1:45678/callback",
      scopes: ["spaces:read", "questions:read"],
      codeChallenge: pkce.challenge,
      state: pkce.state,
    }),
  );
  assert.equal(url.pathname, "/api/oauth/authorize");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "spaces:read questions:read");
});

test("Desktop bridge discovery & env resolution", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "inkmate-sdk-bridge-"));
  try {
    const file = path.join(dir, "local-bridge.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        pid: 12345,
        port: 17890,
        api_base: "http://127.0.0.1:17890",
        token: "bridge_token_1234567890abcdef",
        started_at: "2026-12-23T00:00:00.000Z",
      }),
    );
    const discovered = discoverDesktopBridge({ bridgeFile: file });
    assert.ok(discovered);
    assert.equal(discovered.port, 17890);

    const connDesk = resolveInkmateConnectionFromEnv({ INKMATE_BRIDGE_FILE: file });
    assert.deepEqual(connDesk, {
      baseUrl: "http://127.0.0.1:17890",
      token: "bridge_token_1234567890abcdef",
      mode: "desktop",
    });

    const connRemote = resolveInkmateConnectionFromEnv({
      INKMATE_BASE_URL: "https://inkmate.work/",
      INKMATE_TOKEN: "tku_test",
      INKMATE_BRIDGE_FILE: file,
    });
    assert.deepEqual(connRemote, {
      baseUrl: "https://inkmate.work",
      token: "tku_test",
      mode: "remote",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("InkmateClient HTTP calls, error translation, and binary docx export", async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== "Bearer tku_valid") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_token", error_description: "令牌无效" }));
      return;
    }
    if (url.pathname === "/api/open/v1/spaces") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [{ id: 1, name: "数学", is_public: false, readonly: false, domain_profile_key: "math", sort: 0, created_at: "" }], total: 1 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/open/v1/questions") {
      assert.equal(url.searchParams.get("space_id"), "1");
      assert.equal(url.searchParams.get("catalog_id"), "10");
      assert.equal(url.searchParams.get("tags"), "导数");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 20, total_pages: 0 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/open/v1/knowledge") {
      assert.equal(url.searchParams.get("space_id"), "1");
      assert.equal(url.searchParams.get("keyword"), "费马");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [], total: 0, page: 1, page_size: 20 }));
      return;
    }
    if (url.pathname === "/api/open/v1/export/docx") {
      res.writeHead(200, { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
      res.end(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      return;
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "insufficient_scope", scope: "questions:write" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const client = new InkmateClient({ baseUrl: `http://127.0.0.1:${port}`, token: "tku_valid" });
    const spaces = await client.listSpaces();
    assert.equal(spaces.total, 1);
    assert.equal(spaces.items[0].name, "数学");

    const qs = await client.listQuestions({ spaceId: 1, catalogId: 10, tag: "导数" });
    assert.equal(qs.total, 0);

    const ks = await client.listKnowledgeCards({ spaceId: 1, q: "费马" });
    assert.equal(ks.total, 0);

    const docx = await client.exportDocx({ question_ids: [1] });
    assert.equal(docx[0], 0x50);
    assert.equal(docx[1], 0x4b);

    await assert.rejects(
      () => client.createQuestion({ catalog_id: 1, stem: "x" }),
      (err) => err instanceof InkmateApiError && err.status === 403 && err.code === "insufficient_scope",
    );

    client.setToken("tku_bad");
    await assert.rejects(
      () => client.listSpaces(),
      (err) => err instanceof InkmateApiError && err.status === 401 && err.code === "invalid_token",
    );
  } finally {
    server.close();
  }
});

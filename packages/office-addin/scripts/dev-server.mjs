// 本地静态侧载服务器（零外部依赖）：供 Microsoft Word / WPS Office 侧载与浏览器预览使用。
// 支持 HTTP（WPS 与本地预览）及 HTTPS（TLS_CERT + TLS_KEY，供 Microsoft Word 侧载），
// 并仅在本机回环暴露 /__inkmate/desktop-bridge 用于自动探测同砚桌面端 local-bridge.json。

import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function candidateBridgeFiles(env = process.env) {
  const dirs = [];
  const explicit = env.TIKU_DATA_DIR?.trim() || env.SJEP_DATA_DIR?.trim();
  if (explicit) dirs.push(path.resolve(explicit));
  const home = os.homedir();
  if (process.platform === "darwin") {
    dirs.push(path.join(home, "Library", "Application Support", "题库", "data"));
    dirs.push(path.join(home, "Library", "Application Support", "SJEP题库", "data"));
  } else if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    dirs.push(path.join(appData, "题库", "data"));
    dirs.push(path.join(appData, "SJEP题库", "data"));
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
    dirs.push(path.join(xdg, "题库", "data"));
    dirs.push(path.join(xdg, "SJEP题库", "data"));
  }
  return dirs.map((d) => path.join(d, "local-bridge.json"));
}

export function discoverLocalDesktopBridge({ bridgeFile, env = process.env } = {}) {
  const candidates = bridgeFile ? [path.resolve(bridgeFile)] : candidateBridgeFiles(env);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (
        typeof parsed.api_base === "string" &&
        parsed.api_base.startsWith("http://127.0.0.1:") &&
        typeof parsed.token === "string" &&
        parsed.token.length >= 16
      ) {
        return {
          version: Number(parsed.version || 1),
          pid: Number(parsed.pid || 0),
          port: Number(parsed.port || new URL(parsed.api_base).port || 0),
          api_base: parsed.api_base,
          token: parsed.token,
          started_at: String(parsed.started_at || ""),
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function createAddinServer({
  distDir = path.resolve(import.meta.dirname, "..", "dist"),
  tlsCertPath,
  tlsKeyPath,
  bridgeFile,
} = {}) {
  const distRoot = path.resolve(distDir);

  const handler = (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "@inkmate/office-addin" }));
      return;
    }

    if (pathname === "/__inkmate/desktop-bridge") {
      const remote = req.socket?.remoteAddress || "";
      const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!isLoopback) {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "仅允许本机回环访问桌面桥接探测" }));
        return;
      }
      const bridge = discoverLocalDesktopBridge({ bridgeFile });
      if (!bridge) {
        res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "未在本机数据目录发现运行中的同砚桌面端 local-bridge.json" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(bridge));
      return;
    }

    let relativePath = pathname === "/" ? "/taskpane/index.html" : pathname;
    if (relativePath.endsWith("/")) relativePath += "index.html";

    const resolved = path.resolve(distRoot, `.${relativePath}`);
    if (!resolved.startsWith(distRoot + path.sep) && resolved !== distRoot) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let targetFile = resolved;
    if (existsSync(targetFile) && statSync(targetFile).isDirectory()) {
      targetFile = path.join(targetFile, "index.html");
    }

    if (!existsSync(targetFile)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "content-type": contentType });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(readFileSync(targetFile));
  };

  if (tlsCertPath && tlsKeyPath) {
    return https.createServer(
      {
        cert: readFileSync(tlsCertPath),
        key: readFileSync(tlsKeyPath),
      },
      handler,
    );
  }
  return http.createServer(handler);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const portFlagIdx = args.indexOf("--port");
  const port = Number(
    (portFlagIdx !== -1 ? args[portFlagIdx + 1] : undefined) ||
      process.env.INKMATE_ADDIN_PORT ||
      process.env.PORT ||
      38443,
  );
  const host = process.env.INKMATE_ADDIN_HOST || "127.0.0.1";
  const tlsCertPath = process.env.TLS_CERT || "";
  const tlsKeyPath = process.env.TLS_KEY || "";
  const distDir = path.resolve(import.meta.dirname, "..", "dist");

  if (!existsSync(path.join(distDir, "taskpane", "index.html"))) {
    console.warn("[office-addin] 未检测到 dist/ 构建产物，请先运行 npm run build --workspace=@inkmate/office-addin");
  }

  const server = createAddinServer({ distDir, tlsCertPath, tlsKeyPath });
  const scheme = tlsCertPath && tlsKeyPath ? "https" : "http";
  server.listen(port, host, () => {
    console.log(`[office-addin] 侧载服务已启动：`);
    console.log(`  Taskpane 预览 : ${scheme}://${host}:${port}/taskpane/index.html`);
    console.log(`  WPS 加载项目录: ${scheme}://${host}:${port}/wps-addon/`);
    console.log(`  Word 清单文件 : ${path.join(distDir, "word-manifest.xml")}`);
  });
}

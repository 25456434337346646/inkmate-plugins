// 构建脚本（零外部依赖）：组装 dist/taskpane/、dist/word-manifest.xml 与 dist/wps-addon/。

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(root, "src");
const manifestsDir = path.join(root, "manifests");
const distDir = path.join(root, "dist");

const wordOrigin = (process.env.INKMATE_ADDIN_ORIGIN || "https://127.0.0.1:38443").trim().replace(/\/+$/, "");
const wpsOrigin = (process.env.INKMATE_WPS_ORIGIN || process.env.INKMATE_ADDIN_ORIGIN || "http://127.0.0.1:38443")
  .trim()
  .replace(/\/+$/, "");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// 1. 组装自包含的 dist/taskpane/（Word 与 WPS 双端复用同一套 Web UI）
const distTaskpane = path.join(distDir, "taskpane");
mkdirSync(distTaskpane, { recursive: true });
cpSync(path.join(srcDir, "taskpane", "index.html"), path.join(distTaskpane, "index.html"));
cpSync(path.join(srcDir, "taskpane", "taskpane.css"), path.join(distTaskpane, "taskpane.css"));
cpSync(path.join(srcDir, "taskpane", "assets"), path.join(distTaskpane, "assets"), { recursive: true });
cpSync(path.join(srcDir, "shared"), path.join(distTaskpane, "shared"), { recursive: true });
cpSync(path.join(srcDir, "adapters"), path.join(distTaskpane, "adapters"), { recursive: true });

// 重写 taskpane.js 内的相对导入，使 dist/taskpane/ 可独立部署至任意静态站点
const taskpaneJs = readFileSync(path.join(srcDir, "taskpane", "taskpane.js"), "utf8")
  .replace(/from "\.\.\/shared\//g, 'from "./shared/')
  .replace(/from "\.\.\/adapters\//g, 'from "./adapters/');
writeFileSync(path.join(distTaskpane, "taskpane.js"), taskpaneJs, "utf8");

// 2. 组装 Microsoft Word manifest（dist/word-manifest.xml）
const wordManifest = readFileSync(path.join(manifestsDir, "word-manifest.xml"), "utf8").replaceAll(
  "https://127.0.0.1:38443",
  wordOrigin,
);
writeFileSync(path.join(distDir, "word-manifest.xml"), wordManifest, "utf8");

// 3. 组装 WPS JS Add-in（dist/wps-addon/）
const distWps = path.join(distDir, "wps-addon");
mkdirSync(distWps, { recursive: true });
cpSync(path.join(manifestsDir, "wps-addon", "ribbon.xml"), path.join(distWps, "ribbon.xml"));
cpSync(path.join(manifestsDir, "wps-addon", "main.js"), path.join(distWps, "main.js"));
cpSync(path.join(manifestsDir, "wps-addon", "index.html"), path.join(distWps, "index.html"));
cpSync(path.join(srcDir, "taskpane", "assets"), path.join(distWps, "assets"), { recursive: true });

const jspluginsXml = readFileSync(path.join(manifestsDir, "wps-addon", "jsplugins.xml"), "utf8").replaceAll(
  "http://127.0.0.1:38443",
  wpsOrigin,
);
writeFileSync(path.join(distWps, "jsplugins.xml"), jspluginsXml, "utf8");

console.log(
  `[office-addin] built dist/ successfully (Word origin: ${wordOrigin}, WPS origin: ${wpsOrigin})`,
);

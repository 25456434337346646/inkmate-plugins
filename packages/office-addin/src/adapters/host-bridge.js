// 统一宿主桥接层：自动识别 Microsoft Word (Office.js) / WPS 文字 (JS Add-in) / 浏览器独立预览，
// 向上层共享 Taskpane UI 暴露一致的 detectHost()、insertQuestionOoxml() 与 getSelectedQuestionText()。

import { extractTextFromOoxml } from "../shared/reverse-parser.js";
import { getSelectedContentFromWord, insertOoxmlInWord, isWordHost } from "./word-adapter.js";
import {
  buildFallbackHtmlFromOoxml,
  getSelectedContentFromWps,
  insertOoxmlInWps,
  isWpsHost,
  resolveWpsApplication,
  triggerDocxDownload,
} from "./wps-adapter.js";

export { buildFallbackHtmlFromOoxml, triggerDocxDownload };

export function detectHost(win = globalThis) {
  if (isWordHost(win)) {
    return {
      host: "word",
      label: "Microsoft Word",
      detail: "Office.js 原生 OOXML 通道",
      capabilities: {
        nativeOoxml: true,
        readSelection: true,
        readOoxml: true,
        docxFallback: true,
      },
    };
  }

  if (isWpsHost(win)) {
    const app = resolveWpsApplication(win);
    const sel = app?.Selection || app?.ActiveDocument?.ActiveWindow?.Selection || null;
    const nativeOoxml = Boolean(
      typeof sel?.InsertXML === "function" ||
        typeof sel?.Range?.InsertXML === "function" ||
        typeof sel?.insertOoxml === "function",
    );
    return {
      host: "wps",
      label: "WPS 文字",
      detail: nativeOoxml ? "WPS JS 原生 InsertXML 通道" : "WPS JS 加载项（兼容降级通道）",
      capabilities: {
        nativeOoxml,
        readSelection: Boolean(sel),
        readOoxml: Boolean(sel && ("WordOpenXML" in sel || "XML" in sel)),
        docxFallback: true,
      },
    };
  }

  return {
    host: "browser",
    label: "浏览器预览",
    detail: "独立预览模式（支持导出 .docx 下载）",
    capabilities: {
      nativeOoxml: false,
      readSelection: Boolean(typeof win?.getSelection === "function"),
      readOoxml: false,
      docxFallback: true,
    },
  };
}

export async function waitForHostReady(win = globalThis, timeoutMs = 1500) {
  if (win?.Office && typeof win.Office.onReady === "function") {
    try {
      await Promise.race([
        new Promise((resolve) => {
          try {
            win.Office.onReady(() => resolve());
          } catch {
            resolve();
          }
        }),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    } catch {
      // 忽略超时或宿主初始化错误
    }
  }
  return detectHost(win);
}

export async function insertQuestionOoxml(result, options = {}) {
  const win = options.win ?? globalThis;
  const info = detectHost(win);

  if (info.host === "word") {
    return insertOoxmlInWord(result, options);
  }

  if (info.host === "wps") {
    return insertOoxmlInWps(result, options);
  }

  // 独立浏览器预览模式：提供 .docx 下载与 OOXML 预览回执
  const fileName = result?.file_name || "同砚题目.docx";
  const warnings = Array.isArray(result?.warnings) ? [...result.warnings] : [];
  const ooxml = typeof result?.ooxml === "string" ? result.ooxml : "";
  const docxBase64 = typeof result?.docx_base64 === "string" ? result.docx_base64 : "";

  if (docxBase64 && options.downloadFallback !== false) {
    const dl = triggerDocxDownload(docxBase64, fileName, win);
    return {
      ok: true,
      host: "browser",
      method: dl.downloaded ? "browser_docx_download" : "browser_preview",
      fileName,
      downloaded: dl.downloaded,
      byteLength: dl.byteLength,
      ooxmlLength: ooxml.length,
      warnings,
      message: dl.downloaded
        ? `当前为浏览器预览模式，已为你下载 ${fileName}（含原生可编辑公式）`
        : `当前为浏览器预览模式，已获取 OOXML（${ooxml.length} 字符）`,
    };
  }

  return {
    ok: true,
    host: "browser",
    method: "browser_preview",
    fileName,
    downloaded: false,
    ooxmlLength: ooxml.length,
    warnings,
    message: `当前为浏览器预览模式，已获取 OOXML（${ooxml.length} 字符）`,
  };
}

export async function getSelectedContent(options = {}) {
  const win = options.win ?? globalThis;
  const info = detectHost(win);

  if (info.host === "word") {
    return getSelectedContentFromWord(options);
  }

  if (info.host === "wps") {
    return getSelectedContentFromWps(options);
  }

  let text = "";
  try {
    text = win?.getSelection?.()?.toString?.() || "";
  } catch {
    text = "";
  }
  return {
    host: "browser",
    text: text.trim(),
    ooxml: "",
  };
}

export async function getSelectedQuestionText(options = {}) {
  const content = await getSelectedContent(options);
  if (content.text && content.text.trim()) {
    return content.text.trim();
  }
  if (content.ooxml && content.ooxml.trim()) {
    return extractTextFromOoxml(content.ooxml).trim();
  }
  return "";
}

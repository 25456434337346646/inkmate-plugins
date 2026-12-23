// WPS Office (WPS JS Add-in) 宿主适配器：
// 优先原生 Selection/Range.InsertXML 插入 Flat OPC OOXML（原生 OMML 公式 + 配图），
// 次选临时 DOCX InsertFile / Clean HTML 插入，并始终提供 .docx 下载兜底。

import { extractTextFromOoxml } from "../shared/reverse-parser.js";

export function resolveWpsApplication(win = globalThis) {
  if (!win || typeof win !== "object") return null;
  if (typeof win.wps?.WpsApplication === "function") {
    try {
      const app = win.wps.WpsApplication();
      if (app) return app;
    } catch {
      // 忽略异常，继续尝试其他句柄
    }
  }
  if (win.Application && typeof win.Application === "object") return win.Application;
  if (win.wps?.Application && typeof win.wps.Application === "object") return win.wps.Application;
  return null;
}

export function isWpsHost(win = globalThis) {
  if (!win || typeof win !== "object") return false;
  if (win.Word && typeof win.Word.run === "function") return false;
  return Boolean(win.wps || win.Application);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildFallbackHtmlFromOoxml(ooxml) {
  const plain = extractTextFromOoxml(ooxml);
  if (!plain.trim()) return "";
  return plain
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("\n");
}

export function base64ToUint8Array(base64) {
  const clean = String(base64 || "").replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  if (typeof atob === "function") {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  return new Uint8Array(Buffer.from(clean, "base64"));
}

export function triggerDocxDownload(docxBase64, fileName = "同砚题目.docx", win = globalThis) {
  const bytes = docxBase64 instanceof Uint8Array ? docxBase64 : base64ToUint8Array(docxBase64);
  if (!bytes.length) {
    return { downloaded: false, fileName, byteLength: 0, reason: "missing_docx_bytes" };
  }
  const doc = win?.document;
  const UrlApi = win?.URL ?? globalThis.URL;
  const BlobApi = win?.Blob ?? globalThis.Blob;
  if (!doc || typeof doc.createElement !== "function" || !UrlApi || typeof UrlApi.createObjectURL !== "function") {
    return { downloaded: false, fileName, byteLength: bytes.length, reason: "no_dom" };
  }
  const blob = new BlobApi([bytes], {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  const href = UrlApi.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = href;
  link.download = fileName;
  link.style.display = "none";
  doc.body?.appendChild?.(link);
  link.click?.();
  doc.body?.removeChild?.(link);
  setTimeout(() => {
    try {
      UrlApi.revokeObjectURL?.(href);
    } catch {
      // ignore
    }
  }, 5000);
  return { downloaded: true, fileName, byteLength: bytes.length };
}

function getWpsSelection(app) {
  if (!app) return null;
  return app.Selection || app.ActiveDocument?.ActiveWindow?.Selection || null;
}

export async function insertOoxmlInWps(result, { win = globalThis, location = "Replace" } = {}) {
  const app = resolveWpsApplication(win);
  const selection = getWpsSelection(app);
  const warnings = Array.isArray(result?.warnings) ? [...result.warnings] : [];
  const fileName = result?.file_name || "同砚题目.docx";
  const ooxml = typeof result?.ooxml === "string" ? result.ooxml : "";
  const docxBase64 = typeof result?.docx_base64 === "string" ? result.docx_base64 : "";

  // 1) 优先原生 InsertXML（支持原生可编辑 OMML 公式与嵌入图片）
  if (ooxml && selection) {
    try {
      if (typeof selection.InsertXML === "function") {
        selection.InsertXML(ooxml);
        return {
          ok: true,
          host: "wps",
          method: "wps_insert_xml",
          fileName,
          warnings,
          message: "已通过 WPS 原生 InsertXML 插入（保留可编辑 OMML 公式与配图）",
        };
      }
      if (selection.Range && typeof selection.Range.InsertXML === "function") {
        selection.Range.InsertXML(ooxml);
        return {
          ok: true,
          host: "wps",
          method: "wps_range_insert_xml",
          fileName,
          warnings,
          message: "已通过 WPS Range.InsertXML 插入（保留可编辑 OMML 公式与配图）",
        };
      }
      if (typeof selection.insertOoxml === "function") {
        await selection.insertOoxml(ooxml, location);
        return {
          ok: true,
          host: "wps",
          method: "wps_insert_ooxml",
          fileName,
          warnings,
          message: "已通过 WPS OOXML 接口插入题目",
        };
      }
    } catch (err) {
      warnings.push({
        message: `WPS 原生 InsertXML 未成功，已自动启用降级通道：${err?.message || String(err)}`,
      });
    }
  }

  // 2) 次选：若 WPS 暴露 FileSystem + Selection.InsertFile，可写临时 .docx 后原生插入
  if (docxBase64 && selection && typeof selection.InsertFile === "function" && win?.wps?.FileSystem) {
    try {
      const fsApi = win.wps.FileSystem;
      const envTemp =
        (typeof win.wps?.Env?.GetTempPath === "function" ? win.wps.Env.GetTempPath() : "") || "/tmp";
      const sep = envTemp.includes("\\") ? "\\" : "/";
      const cleanBase = envTemp.replace(/[\\/]+$/, "");
      const tempPath = `${cleanBase}${sep}inkmate-${Date.now()}.docx`;
      const bytes = base64ToUint8Array(docxBase64);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      if (typeof fsApi.writeAsBinaryString === "function") {
        fsApi.writeAsBinaryString(tempPath, binary);
        selection.InsertFile(tempPath);
        return {
          ok: true,
          host: "wps",
          method: "wps_insert_file",
          fileName,
          warnings,
          message: "已通过 WPS InsertFile 原生插入 .docx 题目片段",
        };
      }
    } catch (err) {
      warnings.push({
        message: `WPS InsertFile 插入失败，继续尝试降级方案：${err?.message || String(err)}`,
      });
    }
  }

  // 3) 再次选：WPS HTML 插入（若有 InsertHtml）
  const fallbackHtml = buildFallbackHtmlFromOoxml(ooxml);
  if (fallbackHtml && selection) {
    try {
      if (typeof selection.InsertHtml === "function") {
        selection.InsertHtml(fallbackHtml);
        warnings.push({ message: "当前 WPS 版本不支持 InsertXML，已降级为干净 HTML 插入；如需原生公式请下载 .docx" });
        return {
          ok: true,
          host: "wps",
          method: "wps_html_fallback",
          fileName,
          fallbackHtml,
          warnings,
          message: "已降级为 HTML 插入到 WPS 文档（亦可点击下载 .docx 获取原生公式）",
        };
      }
    } catch (err) {
      warnings.push({
        message: `WPS InsertHtml 失败：${err?.message || String(err)}`,
      });
    }
  }

  // 4) 最终兜底：自动触发 .docx 下载，保证原生 OMML 公式与配图不丢失
  if (docxBase64) {
    const dl = triggerDocxDownload(docxBase64, fileName, win);
    warnings.push({
      message: "当前 WPS 宿主未开放 OOXML 直插接口，已为你提供原生公式 .docx 文件下载，可在 WPS 中通过「插入 → 对象 → 文件中的文字」导入",
    });
    return {
      ok: true,
      host: "wps",
      method: "wps_docx_download_fallback",
      fileName,
      downloaded: dl.downloaded,
      byteLength: dl.byteLength,
      fallbackHtml,
      warnings,
      message: dl.downloaded
        ? `已自动下载 ${fileName}（包含原生可编辑公式，可在 WPS 中直接打开或插入）`
        : `已生成 ${fileName}（请在侧边栏点击下载 .docx）`,
    };
  }

  throw new Error("当前 WPS 宿主不支持 InsertXML，且服务端未返回 docx_base64 兜底数据");
}

export async function getSelectedContentFromWps({ win = globalThis } = {}) {
  const app = resolveWpsApplication(win);
  const selection = getWpsSelection(app);
  if (!selection) {
    return { host: "wps", text: "", ooxml: "" };
  }

  let rawText = "";
  try {
    rawText = typeof selection.Text === "string" ? selection.Text : typeof selection.Range?.Text === "string" ? selection.Range.Text : "";
  } catch {
    rawText = "";
  }

  let ooxml = "";
  try {
    ooxml =
      (typeof selection.WordOpenXML === "string" && selection.WordOpenXML) ||
      (typeof selection.Range?.WordOpenXML === "string" && selection.Range.WordOpenXML) ||
      (typeof selection.XML === "string" && selection.XML) ||
      "";
  } catch {
    ooxml = "";
  }

  const text = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\u0007/g, " ").trim();
  return {
    host: "wps",
    text,
    ooxml,
  };
}

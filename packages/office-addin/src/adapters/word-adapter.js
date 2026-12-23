// Microsoft Word (Office.js) 宿主适配器：原生 insertOoxml 与选区读取。

export function isWordHost(win = globalThis) {
  if (!win || typeof win !== "object") return false;
  if (win.Word && typeof win.Word.run === "function") return true;
  const host = win.Office?.context?.host;
  if (host && String(host).toLowerCase() === "word") return true;
  return false;
}

export async function insertOoxmlInWord(result, { win = globalThis, location = "Replace" } = {}) {
  if (!result || typeof result.ooxml !== "string" || !result.ooxml.trim()) {
    throw new Error("未收到可插入的 Flat OPC OOXML 内容");
  }
  if (!win?.Word || typeof win.Word.run !== "function") {
    throw new Error("当前环境未就绪 Microsoft Word Office.js 运行时");
  }

  await win.Word.run(async (context) => {
    const selection = context.document.getSelection();
    selection.insertOoxml(result.ooxml, location);
    await context.sync();
  });

  return {
    ok: true,
    host: "word",
    method: "insertOoxml",
    fileName: result.file_name || "同砚题目.docx",
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    message: "已通过 Word 原生 OOXML 插入（保留可编辑 OMML 公式与配图）",
  };
}

export async function getSelectedContentFromWord({ win = globalThis } = {}) {
  if (!win?.Word || typeof win.Word.run !== "function") {
    throw new Error("当前环境未就绪 Microsoft Word Office.js 运行时");
  }

  return win.Word.run(async (context) => {
    const selection = context.document.getSelection();
    if (typeof selection.load === "function") {
      selection.load("text");
    }
    let ooxmlResult = null;
    if (typeof selection.getOoxml === "function") {
      try {
        ooxmlResult = selection.getOoxml();
      } catch {
        ooxmlResult = null;
      }
    }
    await context.sync();
    return {
      host: "word",
      text: typeof selection.text === "string" ? selection.text : "",
      ooxml: typeof ooxmlResult?.value === "string" ? ooxmlResult.value : "",
    };
  });
}

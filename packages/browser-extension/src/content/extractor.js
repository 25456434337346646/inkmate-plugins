// 同砚剪题助手内容脚本（经典脚本格式，兼容 Chrome / Edge / Firefox chrome.scripting.executeScript）。
// 包含：
// 1. 网页 DOM 公式无损提取器（KaTeX / MathJax v2 & v3 / MathML / 公式图片 → 0 点数 Markdown + LaTeX）
// 2. 交互式框选区域截图遮罩（startRegionSnip）
// 3. Overleaf 编辑器 LaTeX 一键插入（CodeMirror 6 / Monaco / CodeMirror 5 / textarea）
// 4. 英语划词与语境例句捕获助手

(function initInkmateExtractor(globalScope) {
  if (globalScope.__INKMATE_EXTRACTOR__ && globalScope.__INKMATE_CLIPPER_LISTENER_READY__) {
    return;
  }

  const NODE_ELEMENT = 1;
  const NODE_TEXT = 3;
  const NODE_FRAGMENT = 11;

  const BLOCK_TAGS = new Set([
    "P",
    "DIV",
    "SECTION",
    "ARTICLE",
    "MAIN",
    "HEADER",
    "FOOTER",
    "BLOCKQUOTE",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "TR",
    "UL",
    "OL",
    "DL",
    "DT",
    "DD",
    "TABLE",
    "FIGURE",
    "FIGCAPTION",
  ]);

  const SKIP_TAGS = new Set(["STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "AUDIO", "VIDEO"]);

  const FORMULA_ALT_HINT = /\\(?:frac|sqrt|sum|int|lim|prod|alpha|beta|gamma|theta|lambda|pi|infty|cdot|times|leq|geq|neq|approx|sin|cos|tan|log|ln|vec|overline|underline|left|right|begin)\b|[_^]\{/;

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== "function") return "";
    return String(el.getAttribute(name) || "");
  }

  function hasClass(el, className) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === "function") {
      return el.classList.contains(className);
    }
    const cls = getAttr(el, "class");
    return cls.split(/\s+/).includes(className);
  }

  function findFirst(el, predicate) {
    if (!el) return null;
    const children = el.childNodes || [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child.nodeType === NODE_ELEMENT) {
        if (predicate(child)) return child;
        const nested = findFirst(child, predicate);
        if (nested) return nested;
      }
    }
    return null;
  }

  function findTexAnnotation(el) {
    if (!el) return null;
    if (typeof el.querySelector === "function") {
      const found =
        el.querySelector('annotation[encoding="application/x-tex"]') ||
        el.querySelector('annotation[encoding="application/x-latex"]') ||
        el.querySelector('annotation[encoding*="tex" i]');
      if (found) return found;
    }
    return findFirst(el, (node) => {
      const tag = String(node.tagName || "").toLowerCase();
      if (tag !== "annotation") return false;
      const enc = getAttr(node, "encoding").toLowerCase();
      return enc.includes("tex");
    });
  }

  /**
   * 去除已存在的数学公式定界符（$...$ / $$...$$ / \(...\) / \[...\]），防止套娃。
   */
  function stripMathDelimiters(raw) {
    let tex = String(raw || "").trim();
    if (!tex) return "";
    if (tex.startsWith("$$") && tex.endsWith("$$") && tex.length > 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("\\[") && tex.endsWith("\\]") && tex.length > 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("\\(") && tex.endsWith("\\)") && tex.length > 4) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith("$") && tex.endsWith("$") && tex.length > 2 && !tex.startsWith("$$")) {
      tex = tex.slice(1, -1).trim();
    }
    return tex.replace(/\r\n/g, "\n").trim();
  }

  function formatLatex(rawTex, isDisplay) {
    const tex = stripMathDelimiters(rawTex);
    if (!tex) return "";
    if (isDisplay) {
      return `\n\n$$\n${tex}\n$$\n\n`;
    }
    return `$${tex.replace(/\n+/g, " ")}$`;
  }

  function isFormulaImage(el) {
    const latexAttr =
      getAttr(el, "data-latex") ||
      getAttr(el, "data-tex") ||
      getAttr(el, "data-formula") ||
      getAttr(el, "data-mathml-tex");
    if (latexAttr.trim()) {
      const display =
        getAttr(el, "data-display") === "true" ||
        hasClass(el, "display-math") ||
        hasClass(el, "math-display");
      return { tex: latexAttr, display };
    }
    const alt = getAttr(el, "alt").trim();
    if (!alt) return null;
    const cls = getAttr(el, "class").toLowerCase();
    const src = getAttr(el, "src").toLowerCase();
    const hasFormulaClass =
      /\b(latex|tex|math|formula|katex|mwe-math|eeimg)\b/.test(cls) ||
      Boolean(getAttr(el, "eeimg")) ||
      /latex|math|equation|codecogs|zhimg\.com\/equation/.test(src);
    const hasDelimiters =
      (/^\$\$[\s\S]+\$\$$/.test(alt) ||
        /^\\\[[\s\S]+\\\]$/.test(alt) ||
        /^\\\([\s\S]+\\\)$/.test(alt) ||
        /^\$[^$]+\$$/.test(alt));
    if (hasFormulaClass || hasDelimiters || FORMULA_ALT_HINT.test(alt)) {
      const display =
        /^\$\$[\s\S]+\$\$$/.test(alt) ||
        /^\\\[[\s\S]+\\\]$/.test(alt) ||
        getAttr(el, "eeimg") === "2" ||
        cls.includes("display");
      return { tex: alt, display };
    }
    return null;
  }

  function resolveUrl(src, baseUri) {
    const clean = String(src || "").trim();
    if (!clean) return "";
    if (/^(https?:|data:)/i.test(clean)) return clean;
    if (baseUri) {
      try {
        return new URL(clean, baseUri).toString();
      } catch {
        return clean;
      }
    }
    return clean;
  }

  /**
   * 无损将 DOM 节点 / DocumentFragment 转为包含标准 `$...$` / `$$...$$` LaTeX 的 Markdown。
   */
  function extractNodeToMarkdown(rootNode, options = {}) {
    const doc = options.document || rootNode?.ownerDocument || globalScope.document || null;
    const baseUri = options.baseUri || doc?.baseURI || "";
    const state = {
      formulaCount: 0,
      imageUrls: [],
      emittedMathJaxIds: new Set(),
    };

    function walk(node) {
      if (!node) return "";

      if (node.nodeType === NODE_TEXT) {
        const text = String(node.nodeValue ?? node.textContent ?? "");
        return text.replace(/\u00a0/g, " ");
      }

      if (node.nodeType === NODE_FRAGMENT) {
        let out = "";
        const children = node.childNodes || [];
        for (let i = 0; i < children.length; i += 1) {
          out += walk(children[i]);
        }
        return out;
      }

      if (node.nodeType !== NODE_ELEMENT) return "";

      const tag = String(node.tagName || "").toUpperCase();
      if (SKIP_TAGS.has(tag)) return "";

      // 1. MathJax v2: <script type="math/tex"> 或 <script type="math/tex; mode=display">
      if (tag === "SCRIPT") {
        const typeAttr = getAttr(node, "type").toLowerCase();
        if (typeAttr.startsWith("math/tex")) {
          const scriptId = getAttr(node, "id");
          if (scriptId && state.emittedMathJaxIds.has(scriptId)) {
            return "";
          }
          if (scriptId) state.emittedMathJaxIds.add(scriptId);
          const tex = String(node.textContent || "").trim();
          if (!tex) return "";
          state.formulaCount += 1;
          const isDisplay = typeAttr.includes("mode=display");
          return formatLatex(tex, isDisplay);
        }
        return "";
      }

      // 2. KaTeX: .katex-display / .katex
      if (hasClass(node, "katex-display") || hasClass(node, "katex")) {
        const ann = findTexAnnotation(node);
        if (ann && String(ann.textContent || "").trim()) {
          const isDisplay =
            hasClass(node, "katex-display") ||
            Boolean(node.closest && node.closest(".katex-display"));
          state.formulaCount += 1;
          return formatLatex(ann.textContent, isDisplay);
        }
      }

      // 3. MathJax v3: <mjx-container>
      if (tag === "MJX-CONTAINER") {
        const isDisplay =
          getAttr(node, "display") === "true" ||
          hasClass(node, "MJX-TEX-DISPLAY") ||
          String(getAttr(node, "style")).includes("display: block");
        const ann = findTexAnnotation(node);
        const directTex =
          (ann && String(ann.textContent || "").trim()) ||
          getAttr(node, "data-latex").trim() ||
          getAttr(node, "data-tex").trim();
        if (directTex) {
          state.formulaCount += 1;
          return formatLatex(directTex, isDisplay);
        }
        // 尝试查找内部 script[type^="math/tex"]
        const innerScript = findFirst(node, (child) => {
          return (
            String(child.tagName || "").toUpperCase() === "SCRIPT" &&
            getAttr(child, "type").toLowerCase().startsWith("math/tex")
          );
        });
        if (innerScript && String(innerScript.textContent || "").trim()) {
          state.formulaCount += 1;
          return formatLatex(innerScript.textContent, isDisplay);
        }
      }

      // 4. MathJax v2 渲染壳（.MathJax / .MathJax_Display / .MathJax_Preview）
      // 优先避免与相邻 <script type="math/tex"> 重复；若选区只选中渲染壳则按 id 查回源 script
      if (
        hasClass(node, "MathJax_Preview") ||
        hasClass(node, "MathJax_Display") ||
        hasClass(node, "MathJax")
      ) {
        // 如果容器内部本身就包着 <script type="math/tex">，只提取 script
        const innerScript = findFirst(node, (child) => {
          return (
            String(child.tagName || "").toUpperCase() === "SCRIPT" &&
            getAttr(child, "type").toLowerCase().startsWith("math/tex")
          );
        });
        if (innerScript) {
          return walk(innerScript);
        }

        // 检查紧邻的后续兄弟节点是否就是对应的 script[type^="math/tex"]
        let sib = node.nextSibling;
        while (sib && sib.nodeType === NODE_TEXT && !String(sib.nodeValue || "").trim()) {
          sib = sib.nextSibling;
        }
        if (
          sib &&
          sib.nodeType === NODE_ELEMENT &&
          String(sib.tagName || "").toUpperCase() === "SCRIPT" &&
          getAttr(sib, "type").toLowerCase().startsWith("math/tex")
        ) {
          return "";
        }

        // 局部选区兜底：id="MathJax-Element-3-Frame" → 查 doc.getElementById("MathJax-Element-3")
        const idAttr = getAttr(node, "id");
        const frameMatch = /^(MathJax-Element-\d+)-Frame$/.exec(idAttr);
        if (frameMatch && doc && typeof doc.getElementById === "function") {
          const scriptId = frameMatch[1];
          const scriptEl = doc.getElementById(scriptId);
          if (scriptEl && !state.emittedMathJaxIds.has(scriptId)) {
            state.emittedMathJaxIds.add(scriptId);
            const tex = String(scriptEl.textContent || "").trim();
            if (tex) {
              state.formulaCount += 1;
              const isDisplay =
                hasClass(node, "MathJax_Display") ||
                getAttr(scriptEl, "type").toLowerCase().includes("mode=display");
              return formatLatex(tex, isDisplay);
            }
          }
          return "";
        }
        if (hasClass(node, "MathJax_Preview")) return "";
      }

      // 5. 原生 MathML <math> 带 TeX annotation
      if (tag === "MATH") {
        const ann = findTexAnnotation(node);
        if (ann && String(ann.textContent || "").trim()) {
          const isDisplay = getAttr(node, "display").toLowerCase() === "block";
          state.formulaCount += 1;
          return formatLatex(ann.textContent, isDisplay);
        }
      }

      // 6. 通用带 data-latex / data-tex 属性的公式容器（如知乎 .ztext-math / 洛谷 / 自定义组件）
      const customLatex = getAttr(node, "data-latex") || getAttr(node, "data-tex");
      if (customLatex.trim() && tag !== "IMG") {
        const isDisplay =
          getAttr(node, "data-display") === "true" ||
          hasClass(node, "math-display") ||
          hasClass(node, "display");
        state.formulaCount += 1;
        return formatLatex(customLatex, isDisplay);
      }

      // 7. <img>：优先识别公式图片，否则保留为普通配图 Markdown
      if (tag === "IMG") {
        const formulaImg = isFormulaImage(node);
        if (formulaImg) {
          state.formulaCount += 1;
          return formatLatex(formulaImg.tex, formulaImg.display);
        }
        const src = resolveUrl(getAttr(node, "src"), baseUri);
        if (src) {
          state.imageUrls.push(src);
          const alt = getAttr(node, "alt").trim().replace(/[\[\]]/g, "");
          return `![${alt || "配图"}](${src})`;
        }
        return "";
      }

      if (tag === "BR") return "\n";

      // 跳过纯视觉重复层（KaTeX 的 katex-html 若未命中顶层 .katex）
      if (hasClass(node, "katex-html")) return "";

      // 递归处理子节点
      let inner = "";
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        inner += walk(children[i]);
      }

      if (tag === "PRE") {
        const codeText = inner.replace(/^\n+|\n+$/g, "");
        return codeText ? `\n\n\`\`\`\n${codeText}\n\`\`\`\n\n` : "";
      }
      if (tag === "CODE") {
        const trimmed = inner.trim();
        return trimmed ? `\`${trimmed}\`` : "";
      }
      if (tag === "STRONG" || tag === "B") {
        const trimmed = inner.trim();
        return trimmed ? `**${trimmed}**` : "";
      }
      if (tag === "EM" || tag === "I") {
        const trimmed = inner.trim();
        return trimmed ? `*${trimmed}*` : "";
      }
      if (tag === "LI") {
        const trimmed = inner.trim();
        return trimmed ? `\n- ${trimmed}` : "";
      }
      if (tag === "TD" || tag === "TH") {
        return `${inner.trim()} `;
      }
      if (BLOCK_TAGS.has(tag)) {
        const trimmed = inner.trim();
        return trimmed ? `\n\n${trimmed}\n\n` : "";
      }

      return inner;
    }

    const raw = walk(rootNode);
    const markdown = raw
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return {
      markdown,
      formulaCount: state.formulaCount,
      imageUrls: state.imageUrls,
    };
  }

  /**
   * 启发式将提取的网页 Markdown 拆分成题干、选项、答案与解析草稿。
   */
  function parseDraftFromMarkdown(markdown) {
    const text = String(markdown || "").trim();
    if (!text) {
      return { type: "answer", stem: "", options: [], answer: "", analysis: "" };
    }

    let body = text;
    let answer = "";
    let analysis = "";

    // 提取末尾的「解析：...」
    const analysisMatch = /\n+(?:【?解析】?|解答|详解|Analysis)[：:\s]+([\s\S]+)$/i.exec(body);
    if (analysisMatch) {
      analysis = analysisMatch[1].trim();
      body = body.slice(0, analysisMatch.index).trim();
    }

    // 提取「答案：...」
    const answerMatch = /\n+(?:【?(?:参考)?答案】?|Answer)[：:\s]+([\s\S]+)$/i.exec(body);
    if (answerMatch) {
      answer = answerMatch[1].trim();
      body = body.slice(0, answerMatch.index).trim();
    }

    // 尝试拆分 A. / B. / C. / D. 行首选项
    const lines = body.split("\n");
    const optionLines = [];
    const stemLines = [];
    let inOptions = false;
    const optRegex = /^(?:[（(]?([A-H])[）)]|([A-H])[\.．、:：])\s*(.+)$/;

    for (const line of lines) {
      const trimmed = line.trim();
      const m = optRegex.exec(trimmed);
      if (m && (inOptions || (m[1] || m[2]) === "A")) {
        inOptions = true;
        optionLines.push(m[3].trim());
      } else if (inOptions && trimmed) {
        // 续行归入最后一个选项
        optionLines[optionLines.length - 1] = `${optionLines[optionLines.length - 1]} ${trimmed}`;
      } else {
        stemLines.push(line);
      }
    }

    const hasOptions = optionLines.length >= 2;
    const stem = (hasOptions ? stemLines.join("\n") : body).trim();
    const isMultiAnswer = hasOptions && /^[A-H]{2,}$/i.test(answer.replace(/[\s,，、]/g, ""));
    const type = hasOptions ? (isMultiAnswer ? "multiple" : "single") : "answer";

    return {
      type,
      stem,
      options: hasOptions ? optionLines : [],
      answer,
      analysis,
    };
  }

  /**
   * 提取当前网页选中的内容（无损还原 LaTeX 公式）。
   */
  function extractSelectionMarkdown(doc = globalScope.document, win = globalScope.window) {
    if (!doc || !win || typeof win.getSelection !== "function") {
      return { ok: false, reason: "当前页面不支持读取选区" };
    }
    const selection = win.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return { ok: false, reason: "请先在网页中划选包含题目或公式的内容" };
    }

    const container = doc.createElement("div");
    for (let i = 0; i < selection.rangeCount; i += 1) {
      const range = selection.getRangeAt(i);
      container.appendChild(range.cloneContents());
    }

    const extracted = extractNodeToMarkdown(container, {
      document: doc,
      baseUri: doc.baseURI || win.location?.href || "",
    });
    const plainText = String(selection.toString() || "").trim();
    const markdown = extracted.markdown || plainText;
    if (!markdown) {
      return { ok: false, reason: "选中区域不包含可提取的文本或公式" };
    }

    const draft = parseDraftFromMarkdown(markdown);
    return {
      ok: true,
      markdown,
      plainText,
      formulaCount: extracted.formulaCount,
      imageUrls: extracted.imageUrls,
      draft,
      pageUrl: win.location?.href || "",
      pageTitle: doc.title || "",
    };
  }

  /**
   * 捕获网页划选的英语生词及所在完整语境例句。
   */
  function captureWordSelection(doc = globalScope.document, win = globalScope.window) {
    if (!doc || !win || typeof win.getSelection !== "function") {
      return { ok: false, reason: "无法读取当前页面选区" };
    }
    const selection = win.getSelection();
    const rawSelected = String(selection?.toString() || "").trim();
    if (!rawSelected) {
      return { ok: false, reason: "请先在网页中选中一个英语单词或短语" };
    }

    const cleanedWord = rawSelected
      .replace(/^[\s"'“”‘’()\[\]{}.,;:!?]+|[\s"'“”‘’()\[\]{}.,;:!?]+$/g, "")
      .replace(/\s+/g, " ");
    const headword = cleanedWord.toLowerCase();

    let contextSentence = "";
    try {
      const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
      let container = range?.commonAncestorContainer || null;
      if (container && container.nodeType === NODE_TEXT) {
        container = container.parentNode;
      }
      while (
        container &&
        container.nodeType === NODE_ELEMENT &&
        !BLOCK_TAGS.has(String(container.tagName || "").toUpperCase()) &&
        container.parentNode
      ) {
        container = container.parentNode;
      }
      const blockText = String(container?.textContent || "").replace(/\s+/g, " ").trim();
      if (blockText && blockText.length > cleanedWord.length) {
        const sentences = blockText.split(/(?<=[.!?。！？])\s+/);
        const matched = sentences.find((s) => s.toLowerCase().includes(headword));
        contextSentence = (matched || blockText).slice(0, 420).trim();
      }
    } catch {
      // 忽略例句回溯异常
    }

    return {
      ok: true,
      headword,
      word: cleanedWord,
      context_sentence: contextSentence,
      pageUrl: win.location?.href || "",
      pageTitle: doc.title || "",
    };
  }

  /**
   * 检测当前页面是否为 Overleaf 或包含可写 LaTeX 编辑器。
   */
  function detectOverleafEditor(doc = globalScope.document, win = globalScope.window) {
    const href = String(win?.location?.href || "");
    const isOverleafHost = /(?:^|\.)overleaf\.com/i.test(String(win?.location?.hostname || "")) ||
      /overleaf/i.test(String(doc?.title || ""));

    if (!doc || typeof doc.querySelector !== "function") {
      return { available: false, isOverleafHost, editor: null };
    }
    if (doc.querySelector('.cm-content[contenteditable="true"]')) {
      return { available: true, isOverleafHost, editor: "codemirror6", url: href };
    }
    if (doc.querySelector(".monaco-editor textarea.inputarea") || win?.monaco?.editor) {
      return { available: true, isOverleafHost, editor: "monaco", url: href };
    }
    if (doc.querySelector(".CodeMirror")) {
      return { available: true, isOverleafHost, editor: "codemirror5", url: href };
    }
    const active = doc.activeElement;
    if (active && (active.tagName === "TEXTAREA" || active.isContentEditable)) {
      return {
        available: true,
        isOverleafHost,
        editor: active.tagName === "TEXTAREA" ? "textarea" : "contenteditable",
        url: href,
      };
    }
    if (doc.querySelector("textarea")) {
      return { available: true, isOverleafHost, editor: "textarea", url: href };
    }
    return { available: false, isOverleafHost, editor: null, url: href };
  }

  /**
   * 将同砚 LaTeX 片段插入到 Overleaf / 网页编辑器（支持 CM6 / Monaco / CM5 / textarea）。
   */
  function insertIntoOverleaf(latex, doc = globalScope.document, win = globalScope.window) {
    const snippet = String(latex || "");
    if (!snippet) {
      return { ok: false, reason: "待插入的 LaTeX 内容为空" };
    }
    if (!doc) {
      return { ok: false, reason: "当前环境无可用文档对象" };
    }

    // 1. CodeMirror 6（Overleaf 新版编辑器）
    const cmContent =
      typeof doc.querySelector === "function"
        ? doc.querySelector('.cm-content[contenteditable="true"]')
        : null;
    if (cmContent) {
      // 优先尝试 CM6 内部 cmView dispatch（如页面暴露）
      const cmView = cmContent.cmView?.view || cmContent.closest?.(".cm-editor")?.cmView?.view;
      if (cmView && typeof cmView.dispatch === "function" && cmView.state?.selection?.main) {
        const sel = cmView.state.selection.main;
        cmView.dispatch({
          changes: { from: sel.from, to: sel.to, insert: snippet },
          selection: { anchor: sel.from + snippet.length },
        });
        if (typeof cmView.focus === "function") cmView.focus();
        return { ok: true, editor: "codemirror6" };
      }

      if (typeof cmContent.focus === "function") cmContent.focus();
      if (typeof doc.execCommand === "function") {
        const inserted = doc.execCommand("insertText", false, snippet);
        if (inserted) return { ok: true, editor: "codemirror6" };
      }
      // 降级：直接向 CM6 contenteditable 派发 beforeinput + textNode 写入
      if (typeof globalScope.InputEvent === "function" && typeof cmContent.dispatchEvent === "function") {
        cmContent.dispatchEvent(
          new globalScope.InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "insertText",
            data: snippet,
          }),
        );
      }
      if (typeof cmContent.textContent === "string") {
        cmContent.textContent = `${cmContent.textContent}${snippet}`;
      }
      return { ok: true, editor: "codemirror6" };
    }

    // 2. Monaco Editor
    const monacoModels = win?.monaco?.editor?.getEditors?.();
    if (Array.isArray(monacoModels) && monacoModels.length > 0) {
      const editor = monacoModels[0];
      const selection = editor.getSelection?.();
      if (selection && typeof editor.executeEdits === "function") {
        editor.executeEdits("inkmate-clipper", [
          { range: selection, text: snippet, forceMoveMarkers: true },
        ]);
        editor.focus?.();
        return { ok: true, editor: "monaco" };
      }
    }
    const monacoInput =
      typeof doc.querySelector === "function"
        ? doc.querySelector(".monaco-editor textarea.inputarea")
        : null;
    if (monacoInput) {
      monacoInput.focus?.();
      if (typeof doc.execCommand === "function" && doc.execCommand("insertText", false, snippet)) {
        return { ok: true, editor: "monaco" };
      }
      const start = monacoInput.selectionStart ?? monacoInput.value.length;
      const end = monacoInput.selectionEnd ?? monacoInput.value.length;
      monacoInput.value = `${monacoInput.value.slice(0, start)}${snippet}${monacoInput.value.slice(end)}`;
      if (typeof monacoInput.dispatchEvent === "function" && typeof globalScope.Event === "function") {
        monacoInput.dispatchEvent(new globalScope.Event("input", { bubbles: true }));
      }
      return { ok: true, editor: "monaco" };
    }

    // 3. CodeMirror 5
    const cm5El = typeof doc.querySelector === "function" ? doc.querySelector(".CodeMirror") : null;
    if (cm5El?.CodeMirror && typeof cm5El.CodeMirror.replaceSelection === "function") {
      cm5El.CodeMirror.replaceSelection(snippet);
      cm5El.CodeMirror.focus?.();
      return { ok: true, editor: "codemirror5" };
    }

    // 4. Textarea / Contenteditable 回退
    const active = doc.activeElement;
    const targetTextarea =
      active && String(active.tagName || "").toUpperCase() === "TEXTAREA"
        ? active
        : typeof doc.querySelector === "function"
          ? doc.querySelector("textarea")
          : null;
    if (targetTextarea) {
      targetTextarea.focus?.();
      const val = String(targetTextarea.value || "");
      const start = Number.isInteger(targetTextarea.selectionStart) ? targetTextarea.selectionStart : val.length;
      const end = Number.isInteger(targetTextarea.selectionEnd) ? targetTextarea.selectionEnd : val.length;
      targetTextarea.value = `${val.slice(0, start)}${snippet}${val.slice(end)}`;
      if ("selectionStart" in targetTextarea) {
        targetTextarea.selectionStart = start + snippet.length;
        targetTextarea.selectionEnd = start + snippet.length;
      }
      if (typeof targetTextarea.dispatchEvent === "function" && typeof globalScope.Event === "function") {
        targetTextarea.dispatchEvent(new globalScope.Event("input", { bubbles: true }));
        targetTextarea.dispatchEvent(new globalScope.Event("change", { bubbles: true }));
      }
      return { ok: true, editor: "textarea" };
    }

    if (active && active.isContentEditable) {
      if (typeof doc.execCommand === "function" && doc.execCommand("insertText", false, snippet)) {
        return { ok: true, editor: "contenteditable" };
      }
    }

    return { ok: false, reason: "未检测到 Overleaf 或可编辑文本框，请先点击编辑器光标位置再试" };
  }

  /**
   * 交互式框选网页区域遮罩层：松开鼠标后先彻底移除遮罩再返回坐标，确保截图画面干净无暗罩。
   */
  let activeOverlayCleanup = null;

  function startRegionSnip() {
    if (activeOverlayCleanup) {
      activeOverlayCleanup({ ok: false, cancelled: true });
      activeOverlayCleanup = null;
    }

    return new Promise((resolve) => {
      const doc = globalScope.document;
      const win = globalScope.window;
      if (!doc || !doc.body || !win) {
        resolve({ ok: false, reason: "当前页面不支持框选截图" });
        return;
      }

      const root = doc.createElement("div");
      root.id = "__inkmate_snip_overlay__";
      Object.assign(root.style, {
        position: "fixed",
        inset: "0",
        zIndex: "2147483647",
        cursor: "crosshair",
        userSelect: "none",
        WebkitUserSelect: "none",
        background: "rgba(18, 16, 14, 0.34)",
      });

      const hint = doc.createElement("div");
      hint.textContent = "同砚剪题助手 · 拖动框选题目区域 · 松开即刻截取 · 按 Esc 取消";
      Object.assign(hint.style, {
        position: "fixed",
        top: "18px",
        left: "50%",
        transform: "translateX(-50%)",
        padding: "8px 16px",
        borderRadius: "999px",
        background: "rgba(31, 29, 26, 0.92)",
        color: "#faf7f2",
        fontSize: "13px",
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
        boxShadow: "0 6px 24px rgba(0, 0, 0, 0.28)",
        border: "1px solid rgba(250, 247, 242, 0.16)",
        pointerEvents: "none",
        letterSpacing: "0.02em",
      });

      const box = doc.createElement("div");
      Object.assign(box.style, {
        position: "fixed",
        display: "none",
        border: "2px solid #c94a38",
        borderRadius: "4px",
        background: "rgba(255, 255, 255, 0.04)",
        boxShadow: "0 0 0 9999px rgba(18, 16, 14, 0.42)",
        pointerEvents: "none",
      });

      const sizeBadge = doc.createElement("div");
      Object.assign(sizeBadge.style, {
        position: "fixed",
        display: "none",
        padding: "3px 8px",
        borderRadius: "4px",
        background: "#b83b2a",
        color: "#fff",
        fontSize: "11px",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        pointerEvents: "none",
      });

      root.appendChild(box);
      root.appendChild(sizeBadge);
      root.appendChild(hint);
      doc.documentElement.appendChild(root);

      let dragging = false;
      let startX = 0;
      let startY = 0;
      let curX = 0;
      let curY = 0;
      let finished = false;

      const teardown = (result) => {
        if (finished) return;
        finished = true;
        activeOverlayCleanup = null;
        win.removeEventListener("keydown", onKeyDown, true);
        root.removeEventListener("mousedown", onMouseDown, true);
        win.removeEventListener("mousemove", onMouseMove, true);
        win.removeEventListener("mouseup", onMouseUp, true);
        root.removeEventListener("contextmenu", onCancel, true);
        root.remove();

        // 等待两帧重绘，确保浏览器完全抹掉遮罩层后再调用 captureVisibleTab
        if (result.ok && typeof win.requestAnimationFrame === "function") {
          win.requestAnimationFrame(() => {
            win.requestAnimationFrame(() => resolve(result));
          });
        } else {
          resolve(result);
        }
      };

      activeOverlayCleanup = teardown;

      const updateBox = () => {
        const x = Math.min(startX, curX);
        const y = Math.min(startY, curY);
        const w = Math.abs(curX - startX);
        const h = Math.abs(curY - startY);
        root.style.background = "transparent";
        box.style.display = "block";
        box.style.left = `${x}px`;
        box.style.top = `${y}px`;
        box.style.width = `${w}px`;
        box.style.height = `${h}px`;

        sizeBadge.style.display = "block";
        sizeBadge.textContent = `${Math.round(w)} × ${Math.round(h)} px`;
        sizeBadge.style.left = `${x}px`;
        sizeBadge.style.top = `${Math.max(8, y - 26)}px`;
      };

      const onMouseDown = (event) => {
        if (event.button !== 0) {
          onCancel(event);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        dragging = true;
        startX = event.clientX;
        startY = event.clientY;
        curX = startX;
        curY = startY;
        updateBox();
      };

      const onMouseMove = (event) => {
        if (!dragging) return;
        event.preventDefault();
        curX = event.clientX;
        curY = event.clientY;
        updateBox();
      };

      const onMouseUp = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        dragging = false;
        curX = event.clientX;
        curY = event.clientY;
        const x = Math.min(startX, curX);
        const y = Math.min(startY, curY);
        const width = Math.abs(curX - startX);
        const height = Math.abs(curY - startY);
        if (width < 8 || height < 8) {
          teardown({ ok: false, cancelled: true, reason: "选区过小，已取消截图" });
          return;
        }
        teardown({
          ok: true,
          rect: {
            x,
            y,
            width,
            height,
            dpr: Number(win.devicePixelRatio || 1),
          },
          viewport: {
            width: win.innerWidth,
            height: win.innerHeight,
          },
          pageUrl: win.location?.href || "",
          pageTitle: doc.title || "",
        });
      };

      const onCancel = (event) => {
        event.preventDefault();
        teardown({ ok: false, cancelled: true });
      };

      const onKeyDown = (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          teardown({ ok: false, cancelled: true });
        }
      };

      win.addEventListener("keydown", onKeyDown, true);
      root.addEventListener("mousedown", onMouseDown, true);
      win.addEventListener("mousemove", onMouseMove, true);
      win.addEventListener("mouseup", onMouseUp, true);
      root.addEventListener("contextmenu", onCancel, true);
    });
  }

  globalScope.__INKMATE_EXTRACTOR__ = {
    stripMathDelimiters,
    formatLatex,
    extractNodeToMarkdown,
    extractSelectionMarkdown,
    parseDraftFromMarkdown,
    captureWordSelection,
    detectOverleafEditor,
    insertIntoOverleaf,
    startRegionSnip,
  };

  const ext = globalScope.browser ?? globalScope.chrome;
  if (ext?.runtime?.onMessage && !globalScope.__INKMATE_CLIPPER_LISTENER_READY__) {
    globalScope.__INKMATE_CLIPPER_LISTENER_READY__ = true;
    ext.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== "object") return false;
      if (message.type === "INKMATE_START_REGION_SNIP") {
        startRegionSnip().then(sendResponse);
        return true;
      }
      if (message.type === "INKMATE_EXTRACT_SELECTION") {
        sendResponse(extractSelectionMarkdown());
        return false;
      }
      if (message.type === "INKMATE_CAPTURE_WORD") {
        sendResponse(captureWordSelection());
        return false;
      }
      if (message.type === "INKMATE_DETECT_OVERLEAF") {
        sendResponse(detectOverleafEditor());
        return false;
      }
      if (message.type === "INKMATE_INSERT_OVERLEAF") {
        sendResponse(insertIntoOverleaf(message.latex));
        return false;
      }
      return false;
    });
  }
})(globalThis);

// 选中文档题目反向解析器：将 Word / WPS 选中的纯文本或 OOXML 段落（含原生 OMML 公式）
// 解析为同砚（Inkmate）结构化题目草稿（自动识别题型、提取 A–G 选项、拆分答案与解析）。

const TYPE_PREFIX_MAP = new Map([
  ["单选", "single"],
  ["单选题", "single"],
  ["选择", "single"],
  ["选择题", "single"],
  ["单项选择", "single"],
  ["单项选择题", "single"],
  ["多选", "multiple"],
  ["多选题", "multiple"],
  ["多项选择", "multiple"],
  ["多项选择题", "multiple"],
  ["不定项", "multiple"],
  ["不定项选择", "multiple"],
  ["不定项选择题", "multiple"],
  ["判断", "judge"],
  ["判断题", "judge"],
  ["是非题", "judge"],
  ["填空", "blank"],
  ["填空题", "blank"],
  ["证明", "proof"],
  ["证明题", "proof"],
  ["计算", "calc"],
  ["计算题", "calc"],
  ["解答", "answer"],
  ["解答题", "answer"],
  ["简答", "answer"],
  ["简答题", "answer"],
  ["主观题", "answer"],
  ["综合题", "answer"],
  ["论述题", "answer"],
]);

const INLINE_BLANK_RE =
  /(?:\\_){3,}|_{3,}|＿{2,}|__\d+__|（[\s\u3000]{2,}）|\([\s\u3000]{3,}\)|\\underline\s*\{/;

export function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractBalancedTag(xml, tagName, startPos = 0) {
  const openRe = new RegExp(`<${tagName}(?:\\s[^>]*)?>`, "g");
  openRe.lastIndex = startPos;
  const openMatch = openRe.exec(xml);
  if (!openMatch) return null;
  if (openMatch[0].endsWith("/>")) {
    return {
      full: openMatch[0],
      inner: "",
      start: openMatch.index,
      end: openMatch.index + openMatch[0].length,
    };
  }
  const tokenRe = new RegExp(`<${tagName}(?:\\s[^>]*)?>|</${tagName}>`, "g");
  tokenRe.lastIndex = openMatch.index + openMatch[0].length;
  let depth = 1;
  let m;
  while ((m = tokenRe.exec(xml)) !== null) {
    if (m[0].startsWith(`</${tagName}`)) {
      depth -= 1;
      if (depth === 0) {
        const innerStart = openMatch.index + openMatch[0].length;
        return {
          full: xml.slice(openMatch.index, m.index + m[0].length),
          inner: xml.slice(innerStart, m.index),
          start: openMatch.index,
          end: m.index + m[0].length,
        };
      }
    } else if (!m[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return null;
}

function replaceBalancedTag(xml, tagName, replacer) {
  let out = "";
  let cursor = 0;
  while (cursor < xml.length) {
    const found = extractBalancedTag(xml, tagName, cursor);
    if (!found) {
      out += xml.slice(cursor);
      break;
    }
    out += xml.slice(cursor, found.start);
    out += replacer(found.inner, found.full);
    cursor = found.end;
  }
  return out;
}

/**
 * 将常见 Word OMML（<m:oMath> 内部节点）尽力转换为可读 LaTeX 片段。
 */
export function ommlNodeToLatex(xml) {
  let s = String(xml || "").trim();
  // 清理 XML 节点间的格式化空白，同时原样保留 <m:t> 与 <w:t> 内部文本
  s = s.replace(/(<(?:m|w):t(?:\s[^>]*)?>[\s\S]*?<\/(?:m|w):t>)|>\s+</g, (_full, textNode) => (textNode ? textNode : "><"));
  // 移除属性节点（rPr / fPr / radPr / sSupPr 等），仅保留数学内容
  s = s.replace(/<m:[a-zA-Z]+Pr\b[^>]*\/>/g, "");
  s = replaceBalancedTag(s, "m:fPr", () => "");
  s = replaceBalancedTag(s, "m:radPr", () => "");
  s = replaceBalancedTag(s, "m:sSupPr", () => "");
  s = replaceBalancedTag(s, "m:sSubPr", () => "");
  s = replaceBalancedTag(s, "m:sSubSupPr", () => "");
  s = replaceBalancedTag(s, "m:rPr", () => "");
  s = replaceBalancedTag(s, "w:rPr", () => "");

  // 分式 \frac{num}{den}
  s = replaceBalancedTag(s, "m:f", (inner) => {
    const num = extractBalancedTag(inner, "m:num");
    const den = extractBalancedTag(inner, "m:den");
    return `\\frac{${ommlNodeToLatex(num?.inner || "")}}{${ommlNodeToLatex(den?.inner || "")}}`;
  });

  // 根式 \sqrt[deg]{e}
  s = replaceBalancedTag(s, "m:rad", (inner) => {
    const deg = extractBalancedTag(inner, "m:deg");
    const base = extractBalancedTag(inner, "m:e");
    const degLatex = ommlNodeToLatex(deg?.inner || "").trim();
    const baseLatex = ommlNodeToLatex(base?.inner || "").trim();
    return degLatex ? `\\sqrt[${degLatex}]{${baseLatex}}` : `\\sqrt{${baseLatex}}`;
  });

  // 上下标
  s = replaceBalancedTag(s, "m:sSubSup", (inner) => {
    const base = ommlNodeToLatex(extractBalancedTag(inner, "m:e")?.inner || "").trim();
    const sub = ommlNodeToLatex(extractBalancedTag(inner, "m:sub")?.inner || "").trim();
    const sup = ommlNodeToLatex(extractBalancedTag(inner, "m:sup")?.inner || "").trim();
    return `${base}_{${sub}}^{${sup}}`;
  });

  s = replaceBalancedTag(s, "m:sSup", (inner) => {
    const base = ommlNodeToLatex(extractBalancedTag(inner, "m:e")?.inner || "").trim();
    const sup = ommlNodeToLatex(extractBalancedTag(inner, "m:sup")?.inner || "").trim();
    return `${base}^{${sup}}`;
  });

  s = replaceBalancedTag(s, "m:sSub", (inner) => {
    const base = ommlNodeToLatex(extractBalancedTag(inner, "m:e")?.inner || "").trim();
    const sub = ommlNodeToLatex(extractBalancedTag(inner, "m:sub")?.inner || "").trim();
    return `${base}_{${sub}}`;
  });

  // 括号容器 <m:d>
  s = replaceBalancedTag(s, "m:d", (inner) => {
    const begMatch = inner.match(/<m:begChr\b[^>]*m:val="([^"]*)"/);
    const endMatch = inner.match(/<m:endChr\b[^>]*m:val="([^"]*)"/);
    const beg = begMatch ? decodeXmlEntities(begMatch[1]) : "(";
    const end = endMatch ? decodeXmlEntities(endMatch[1]) : ")";
    const cleaned = replaceBalancedTag(inner, "m:dPr", () => "");
    const parts = [];
    let pos = 0;
    while (pos < cleaned.length) {
      const e = extractBalancedTag(cleaned, "m:e", pos);
      if (!e) break;
      parts.push(ommlNodeToLatex(e.inner).trim());
      pos = e.end;
    }
    return `${beg}${parts.join(", ")}${end}`;
  });

  // 剩余文本节点
  const textParts = [];
  let cursor = 0;
  while (cursor < s.length) {
    const nextTag = s.indexOf("<", cursor);
    if (nextTag === -1) {
      textParts.push(decodeXmlEntities(s.slice(cursor)));
      break;
    }
    if (nextTag > cursor) {
      textParts.push(decodeXmlEntities(s.slice(cursor, nextTag)));
    }
    const close = s.indexOf(">", nextTag);
    if (close === -1) break;
    cursor = close + 1;
  }

  return textParts
    .join("")
    .replace(/[\u2212]/g, "-")
    .replace(/\u00d7/g, "\\times ")
    .replace(/\u00f7/g, "\\div ")
    .replace(/\u2264/g, "\\le ")
    .replace(/\u2265/g, "\\ge ")
    .replace(/\u2260/g, "\\ne ")
    .replace(/\u221e/g, "\\infty ")
    .replace(/\s+/g, " ")
    .trim();
}

export function looksLikeOoxml(raw) {
  const s = String(raw || "").trim();
  return s.startsWith("<") && (/<pkg:package\b/i.test(s) || /<w:document\b/i.test(s) || /<w:p\b/i.test(s));
}

/**
 * 从 Word / WPS 返回的 Flat OPC XML 或 WordprocessingML 片段中提取纯文本（并将原生 OMML 公式转为 $...$）。
 */
export function extractTextFromOoxml(ooxml) {
  const raw = String(ooxml || "");
  if (!raw.trim()) return "";

  // 若是 Flat OPC package，优先抽取 /word/document.xml 主文档部分
  let docXml = raw;
  const partMatch = raw.match(
    /<pkg:part\b[^>]*pkg:name="\/?word\/document\.xml"[^>]*>\s*<pkg:xmlData>([\s\S]*?)<\/pkg:xmlData>\s*<\/pkg:part>/i,
  );
  if (partMatch) {
    docXml = partMatch[1];
  } else {
    const bodyMatch = raw.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i);
    if (bodyMatch) docXml = bodyMatch[1];
  }

  const paragraphs = [];
  let cursor = 0;
  while (cursor < docXml.length) {
    const p = extractBalancedTag(docXml, "w:p", cursor);
    if (!p) break;
    cursor = p.end;
    let body = p.inner;

    // 先将 OMML 公式替换为 $...$（用临时占位避免被后续标签剥离）
    const mathTokens = [];
    body = replaceBalancedTag(body, "m:oMathPara", (inner) => {
      const m = extractBalancedTag(inner, "m:oMath");
      const latex = ommlNodeToLatex(m ? m.inner : inner);
      if (!latex) return "";
      const token = `\uE000MATH${mathTokens.length}\uE001`;
      mathTokens.push(`$${latex}$`);
      return token;
    });
    body = replaceBalancedTag(body, "m:oMath", (inner) => {
      const latex = ommlNodeToLatex(inner);
      if (!latex) return "";
      const token = `\uE000MATH${mathTokens.length}\uE001`;
      mathTokens.push(`$${latex}$`);
      return token;
    });

    // 移除段落属性/批注/书签等非正文内容
    body = replaceBalancedTag(body, "w:pPr", () => "");
    body = replaceBalancedTag(body, "w:rPr", () => "");
    body = replaceBalancedTag(body, "w:del", () => "");
    body = body.replace(/<w:tab\b[^>]*\/>/g, "    ");
    body = body.replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n");

    // 提取 <w:t> 及已插入的 math 占位
    let line = "";
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|\uE000MATH(\d+)\uE001|\n| {4}/g;
    let match;
    while ((match = tokenRe.exec(body)) !== null) {
      if (match[1] !== undefined) {
        line += decodeXmlEntities(match[1]);
      } else if (match[2] !== undefined) {
        line += mathTokens[Number(match[2])] || "";
      } else {
        line += match[0];
      }
    }

    const trimmed = line.replace(/[ \t]+\n/g, "\n").trim();
    if (trimmed) paragraphs.push(trimmed);
  }

  return paragraphs.join("\n");
}

function normalizeRawText(raw) {
  return String(raw || "")
    .replace(/\uFEFF/g, "")
    .replace(/\u0007/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u000b/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitAnswerAndAnalysis(text) {
  // 支持行首或行内出现 【答案】/参考答案/答案： 与 【解析】/【详解】/解析：/详解：/解答：
  const markerRe =
    /(^|\n|\s)(【(?:参考|标准)?答案】|\[(?:参考|标准)?答案\]|(?:参考|标准)?答案\s*[：:]|答\s*[：:]|【(?:详解|解析|解答|分析|思路分析)】|\[(?:详解|解析|解答|分析)\]|(?:详解|解析|思路分析)\s*[：:])/g;

  const hits = [];
  let match;
  while ((match = markerRe.exec(text)) !== null) {
    const prefix = match[1];
    const token = match[2];
    const isLineStart = match.index === 0 || prefix === "\n" || text[match.index - 1] === "\n";
    const isBracketed = token.startsWith("【") || token.startsWith("[");
    const isStrongWord = /^(?:参考|标准)?答案|^(?:详解|解析|思路分析)/.test(token);
    // 短标记（如“答：”）仅在行首生效，避免误拆题干里的“回答：”
    if (!isLineStart && !isBracketed && !isStrongWord) continue;
    // “答案：”若不是括号形式，在正文行中只有在行首或紧跟空白后才触发
    if (!isLineStart && !isBracketed && prefix !== " " && prefix !== "\t") continue;

    const kind = /解析|详解|解答|分析/.test(token) ? "analysis" : "answer";
    hits.push({
      kind,
      start: match.index + prefix.length,
      contentStart: match.index + match[0].length,
    });
  }

  if (hits.length === 0) {
    return { body: text.trim(), answer: "", analysis: "" };
  }

  // 取首次出现的 answer 与其后的 analysis（或者先解析再答案）
  const firstStart = hits[0].start;
  const body = text.slice(0, firstStart).trim();
  const answerParts = [];
  const analysisParts = [];

  for (let i = 0; i < hits.length; i += 1) {
    const current = hits[i];
    const nextStart = i + 1 < hits.length ? hits[i + 1].start : text.length;
    const chunk = text.slice(current.contentStart, nextStart).trim();
    if (!chunk) continue;
    if (current.kind === "answer") answerParts.push(chunk);
    else analysisParts.push(chunk);
  }

  return {
    body,
    answer: answerParts.join("\n").trim(),
    analysis: analysisParts.join("\n").trim(),
  };
}

function extractInlineOptionsFromLine(line) {
  // 匹配行内 A. xxx   B. xxx   C. xxx   D. xxx（支持 A-G，分隔符 . ． 、 ) ） 或 (A)/（A））
  const markerRe = /(?:^|[\s\t]{2,}|(?<=[\u4e00-\u9fff\d\$\)])\s+)(?:[（(]([A-G])[）)]|([A-G])\s*[.．、)）])\s*/g;
  const matches = [];
  let m;
  while ((m = markerRe.exec(line)) !== null) {
    const letter = m[1] || m[2];
    matches.push({
      letter,
      index: m.index,
      contentStart: m.index + m[0].length,
    });
  }
  if (matches.length === 0) return null;

  // 校验开头是否从 A..G 连续或属于后续连续字母
  const items = [];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i];
    const end = i + 1 < matches.length ? matches[i + 1].index : line.length;
    const text = line.slice(cur.contentStart, end).trim();
    items.push({ letter: cur.letter, text, start: cur.index });
  }
  return items;
}

function extractOptionsFromBody(body) {
  const lines = body.split("\n");
  const stemLines = [];
  const extracted = [];
  let inOptions = false;
  let expectedCode = "A".charCodeAt(0);

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (!inOptions) stemLines.push(rawLine);
      continue;
    }

    const lineStartMatch = trimmed.match(/^(?:[（(]([A-G])[）)]|([A-G])\s*[.．、)）])\s*(.*)$/);
    if (lineStartMatch) {
      const firstLetter = lineStartMatch[1] || lineStartMatch[2];
      const firstCode = firstLetter.charCodeAt(0);

      // 必须以 A 开启选项区，后续字母严格递增（A->B->C->...->G）
      if ((!inOptions && firstLetter === "A") || (inOptions && firstCode === expectedCode)) {
        const inlineItems = extractInlineOptionsFromLine(trimmed);
        if (inlineItems && inlineItems.length > 1) {
          // 确认行内各选项字母严格递增
          let validSeq = true;
          let probeCode = firstCode;
          for (const item of inlineItems) {
            if (item.letter.charCodeAt(0) !== probeCode) {
              validSeq = false;
              break;
            }
            probeCode += 1;
          }
          if (validSeq) {
            inOptions = true;
            for (const item of inlineItems) {
              extracted.push({ letter: item.letter, text: item.text });
            }
            expectedCode = probeCode;
            continue;
          }
        }
        inOptions = true;
        extracted.push({ letter: firstLetter, text: lineStartMatch[3].trim() });
        expectedCode = firstCode + 1;
        continue;
      }
    }

    // 处理“题干最后一句紧跟 A. xxx B. xxx C. xxx D. xxx”的单行情形
    if (!inOptions && i >= lines.length - 2) {
      const inlineItems = extractInlineOptionsFromLine(trimmed);
      if (inlineItems && inlineItems.length >= 2 && inlineItems[0].letter === "A") {
        let validSeq = true;
        for (let k = 0; k < inlineItems.length; k += 1) {
          if (inlineItems[k].letter.charCodeAt(0) !== "A".charCodeAt(0) + k) {
            validSeq = false;
            break;
          }
        }
        if (validSeq) {
          const prefixStem = trimmed.slice(0, inlineItems[0].start).trim();
          if (prefixStem) stemLines.push(prefixStem);
          inOptions = true;
          for (const item of inlineItems) {
            extracted.push({ letter: item.letter, text: item.text });
          }
          expectedCode = "A".charCodeAt(0) + inlineItems.length;
          continue;
        }
      }
    }

    if (inOptions && extracted.length > 0) {
      // 选项跨行续接
      extracted[extracted.length - 1].text = `${extracted[extracted.length - 1].text}\n${trimmed}`.trim();
    } else {
      stemLines.push(rawLine);
    }
  }

  // 至少识别出 2 个选项（A、B...）才视作有效选项区；否则归还题干
  if (extracted.length < 2) {
    return {
      stem: body.trim(),
      options: [],
    };
  }

  return {
    stem: stemLines.join("\n").trim(),
    options: extracted.map((item) => item.text),
  };
}

function normalizeChoiceAnswer(answer, optionCount) {
  const raw = String(answer || "").trim();
  if (!raw) return "";
  const maxLetter = String.fromCharCode("A".charCodeAt(0) + Math.max(0, optionCount - 1));
  // 去掉括号、顿号、逗号、空格与“选”字，例如“选 A、C” -> “AC”
  const cleaned = raw
    .replace(/^选\s*/, "")
    .replace(/[（()）【】\[\]\s,，、;；.。]/g, "")
    .toUpperCase();
  const allowedRe = new RegExp(`^[A-${maxLetter}]+$`);
  if (cleaned && allowedRe.test(cleaned)) {
    // 去重并按字母序排列
    const unique = [...new Set(cleaned.split(""))].sort().join("");
    return unique;
  }
  return raw;
}

function extractLeadingMeta(stem) {
  let text = stem.trim();
  let number = "";
  let explicitType = null;
  let source = "";

  // 1. 前置题型标签，如 【单选题】、（多选题）、[填空题]
  const typeTagMatch = text.match(/^(?:【([^】]{2,8})】|\[([^\]]{2,8})\]|（([^）]{2,8})）|\(([^)]{2,8})\))\s*/);
  if (typeTagMatch) {
    const label = (typeTagMatch[1] || typeTagMatch[2] || typeTagMatch[3] || typeTagMatch[4] || "").trim();
    if (TYPE_PREFIX_MAP.has(label)) {
      explicitType = TYPE_PREFIX_MAP.get(label);
      text = text.slice(typeTagMatch[0].length).trim();
    }
  }

  // 2. 前置题号，如 "12."、"12、"、"(3)"、"第5题"、"【例2】"
  const numMatch = text.match(/^(?:第\s*(\d+)\s*题|【(例\d+)】|[（(](\d{1,3})[）)]|(\d{1,3})\s*[.．、)）])\s*/);
  if (numMatch) {
    number = numMatch[1] || numMatch[2] || numMatch[3] || numMatch[4] || "";
    text = text.slice(numMatch[0].length).trim();
  }

  // 3. 题号后再次检查题型标签或年份来源，如 "1. （多选）..." 或 "1. (2025·新课标Ⅰ卷)..."
  const postTagMatch = text.match(/^(?:【([^】]{2,24})】|（([^）]{2,24})）|\(([^)]{2,24})\))\s*/);
  if (postTagMatch) {
    const label = (postTagMatch[1] || postTagMatch[2] || postTagMatch[3] || "").trim();
    if (!explicitType && TYPE_PREFIX_MAP.has(label)) {
      explicitType = TYPE_PREFIX_MAP.get(label);
      text = text.slice(postTagMatch[0].length).trim();
    } else if (/20\d{2}|19\d{2}|真题|模拟|联考|期中|期末|高考|考研/.test(label)) {
      source = label;
      text = text.slice(postTagMatch[0].length).trim();
    }
  }

  return { stem: text, number, explicitType, source };
}

function detectQuestionType({ explicitType, stem, options, answer }) {
  if (explicitType) return explicitType;

  if (options.length >= 2) {
    const normalized = normalizeChoiceAnswer(answer, options.length);
    if (/^[A-G]{2,}$/.test(normalized)) return "multiple";
    if (/[（(]\s*多选\s*[）)]|多项选择|不定项/.test(stem)) return "multiple";
    return "single";
  }

  const trimmedAnswer = String(answer || "").trim();
  if (/^(?:正确|错误|对|错|√|×|true|false|t|f)$/i.test(trimmedAnswer) && /判断|正误|对错|正确|错误/.test(stem)) {
    return "judge";
  }

  if (INLINE_BLANK_RE.test(stem)) {
    return "blank";
  }

  return "answer";
}

/**
 * 将 Word/WPS 选中的纯文本或 OOXML 解析为结构化同砚题目草稿。
 * @param {string | { text?: string, ooxml?: string }} input
 */
export function parseQuestionFromSelection(input) {
  const warnings = [];
  let sourceText = "";

  if (typeof input === "string") {
    sourceText = looksLikeOoxml(input) ? extractTextFromOoxml(input) : input;
  } else if (input && typeof input === "object") {
    const ooxml = typeof input.ooxml === "string" ? input.ooxml.trim() : "";
    const text = typeof input.text === "string" ? input.text.trim() : "";
    // 若 OOXML 中包含原生 OMML 公式，优先从 OOXML 抽取以保留公式 LaTeX
    if (ooxml && /<m:oMath\b/i.test(ooxml)) {
      sourceText = extractTextFromOoxml(ooxml) || text;
    } else if (text) {
      sourceText = looksLikeOoxml(text) ? extractTextFromOoxml(text) : text;
    } else if (ooxml) {
      sourceText = extractTextFromOoxml(ooxml);
    }
  }

  const rawText = normalizeRawText(sourceText);
  if (!rawText) {
    return {
      type: "answer",
      number: "",
      stem: "",
      options: [],
      answer: "",
      analysis: "",
      source: "",
      difficulty: 3,
      knowledge: [],
      tags: [],
      rawText: "",
      warnings: ["未读取到有效选中文本，请在文档中选中题目后重试"],
    };
  }

  // 提取可选元数据行（来源：... / 知识点：... / 难度：...）
  let workingText = rawText;
  let metaSource = "";
  let difficulty = 3;
  const knowledge = [];
  const tags = [];

  workingText = workingText
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      const srcMatch = trimmed.match(/^(?:【来源】|来源\s*[：:])\s*(.+)$/);
      if (srcMatch) {
        metaSource = srcMatch[1].trim();
        return false;
      }
      const kpMatch = trimmed.match(/^(?:【知识点】|知识点\s*[：:])\s*(.+)$/);
      if (kpMatch) {
        kpMatch[1]
          .split(/[，,、;；\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((kp) => knowledge.push(kp));
        return false;
      }
      const diffMatch = trimmed.match(/^(?:【难度】|难度\s*[：:])\s*([1-5])(?:\s*星)?$/);
      if (diffMatch) {
        difficulty = Number(diffMatch[1]);
        return false;
      }
      return true;
    })
    .join("\n")
    .trim();

  const { body, answer: rawAnswer, analysis } = splitAnswerAndAnalysis(workingText);
  const { stem: bodyStem, options } = extractOptionsFromBody(body);
  const { stem, number, explicitType, source: leadingSource } = extractLeadingMeta(bodyStem);
  const type = detectQuestionType({ explicitType, stem, options, answer: rawAnswer });
  const answer =
    type === "single" || type === "multiple" ? normalizeChoiceAnswer(rawAnswer, options.length) : rawAnswer;

  if (!stem) {
    warnings.push("题干为空，请手动补充或调整选中范围");
  }
  if ((type === "single" || type === "multiple") && options.length < 2) {
    warnings.push("识别为选择题但未提取到完整选项，请检查选项格式");
  }

  return {
    type,
    number,
    stem,
    options,
    answer,
    analysis,
    source: metaSource || leadingSource,
    difficulty,
    knowledge,
    tags,
    rawText,
    warnings,
  };
}

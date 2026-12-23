// 零依赖 YAML Frontmatter 解析与序列化工具，完整保留 [[双链]] 与用户自定义 Frontmatter 字段。

export interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
  rawFrontmatter: string;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const EMPTY_FRONTMATTER_REGEX = /^---\r?\n---(?:\r?\n|$)/;

function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else out += next;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function splitInlineArrayItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    items.push(current.trim());
  }
  return items;
}

export function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;

  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitInlineArrayItems(inner).map((item) => parseYamlScalar(item));
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function needsYamlQuotes(value: string): boolean {
  if (value === "") return true;
  if (/^\s|\s$/.test(value)) return true;
  if (/^(?:true|false|null|~|yes|no|on|off)$/i.test(value)) return true;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return true;
  if (/[\n\r\t:"'\\[\]{},#&*?|<>=!%@`]/.test(value)) return true;
  if (value.startsWith("-")) return true;
  return false;
}

export function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  const str = String(value);
  if (!needsYamlQuotes(str)) return str;
  const escaped = str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

export function parseFrontmatter(markdown: string): ParsedFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, "");

  const emptyMatch = normalized.match(EMPTY_FRONTMATTER_REGEX);
  if (emptyMatch) {
    return {
      data: {},
      body: normalized.slice(emptyMatch[0].length),
      hasFrontmatter: true,
      rawFrontmatter: "",
    };
  }

  const match = normalized.match(FRONTMATTER_REGEX);
  if (!match) {
    return {
      data: {},
      body: normalized,
      hasFrontmatter: false,
      rawFrontmatter: "",
    };
  }

  const rawFrontmatter = match[1];
  const body = normalized.slice(match[0].length);
  const data: Record<string, unknown> = {};
  const lines = rawFrontmatter.split(/\r?\n/);

  let activeArrayKey: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;

    // 块级列表项 `  - value`
    const listItemMatch = line.match(/^\s*-\s+(.*)$/);
    if (listItemMatch && activeArrayKey !== null) {
      const target = data[activeArrayKey];
      if (Array.isArray(target)) {
        target.push(parseYamlScalar(listItemMatch[1]));
      }
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      activeArrayKey = null;
      continue;
    }

    const key = kvMatch[1];
    const rest = kvMatch[2];

    if (rest.trim() === "") {
      // 查看下一有效行是否为 `- ` 块级列表
      let nextIdx = i + 1;
      while (nextIdx < lines.length && !lines[nextIdx].trim()) nextIdx += 1;
      if (nextIdx < lines.length && /^\s*-\s+/.test(lines[nextIdx])) {
        data[key] = [];
        activeArrayKey = key;
      } else {
        data[key] = null;
        activeArrayKey = null;
      }
      continue;
    }

    activeArrayKey = null;
    data[key] = parseYamlScalar(rest);
  }

  return {
    data,
    body,
    hasFrontmatter: true,
    rawFrontmatter,
  };
}

export function serializeFrontmatter(
  data: Record<string, unknown>,
  orderedKeys: readonly string[] = [],
): string {
  const keys: string[] = [];
  const seen = new Set<string>();

  for (const key of orderedKeys) {
    if (Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined) {
      keys.push(key);
      seen.add(key);
    }
  }
  for (const key of Object.keys(data)) {
    if (!seen.has(key) && data[key] !== undefined) {
      keys.push(key);
      seen.add(key);
    }
  }

  const lines: string[] = ["---"];
  for (const key of keys) {
    const val = data[key];
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of val) {
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      }
    } else {
      lines.push(`${key}: ${formatYamlScalar(val)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

export function composeMarkdown(
  data: Record<string, unknown>,
  body: string,
  orderedKeys: readonly string[] = [],
): string {
  const fm = serializeFrontmatter(data, orderedKeys);
  const cleanBody = body.replace(/^\r?\n+/, "");
  if (!cleanBody) return `${fm}\n`;
  return `${fm}\n\n${cleanBody.replace(/\r\n/g, "\n").replace(/\n*$/, "\n")}`;
}

/**
 * 在不破坏原有 Frontmatter 自定义键与正文的前提下，局部更新笔记的 Frontmatter 字段。
 */
export function updateNoteFrontmatter(
  markdown: string,
  patch: Record<string, unknown>,
  preferredOrder: readonly string[] = [],
): string {
  const parsed = parseFrontmatter(markdown);
  const merged: Record<string, unknown> = { ...parsed.data };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete merged[k];
    else merged[k] = v;
  }
  return composeMarkdown(merged, parsed.body, preferredOrder);
}

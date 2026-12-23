// 零外部依赖构建脚本：使用 Node 22 `stripTypeScriptTypes` 编译 TypeScript，
// 同时产出供 Node 单元测试使用的 ES 模块（dist/esm/*.js）与供 Obsidian 加载的 CommonJS 单文件包（dist/main.js）。

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(root, "src");
const distDir = path.join(root, "dist");
const esmDir = path.join(distDir, "esm");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(esmDir, { recursive: true });

const tsFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith(".ts"))
  .sort();

const esmModules = new Map();

for (const fileName of tsFiles) {
  const source = readFileSync(path.join(srcDir, fileName), "utf8");
  const js = stripTypeScriptTypes(source, { mode: "transform" });
  const base = fileName.slice(0, -3);
  const jsName = `${base}.js`;
  writeFileSync(path.join(esmDir, jsName), js, "utf8");
  writeFileSync(path.join(esmDir, `${base}.d.ts`), source, "utf8");
  esmModules.set(`./${jsName}`, js);
}

function parseBindingList(rawSpecifiers) {
  return rawSpecifiers
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const cleaned = part.replace(/^type\s+/, "").trim();
      const asMatch = cleaned.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (asMatch) return { imported: asMatch[1], local: asMatch[2] };
      return { imported: cleaned, local: cleaned };
    });
}

function resolveImportCall(specifier) {
  if (specifier.startsWith("./")) {
    return `__require(${JSON.stringify(specifier)})`;
  }
  return `require(${JSON.stringify(specifier)})`;
}

/**
 * 将由 `stripTypeScriptTypes` 产出的标准 ESM 模块代码转换为 CommonJS 模块工厂体。
 */
function transformEsmToCjsBody(code, moduleId) {
  const trailingExports = [];

  // 1. 处理所有行首 import 语句（含多行花括号导入）
  let transformed = code.replace(
    /^import\s+([\s\S]*?)\s+from\s+["']([^"']+)["'];?/gm,
    (_full, clause, specifier) => {
      const reqExpr = resolveImportCall(specifier);
      const trimmed = clause.trim();

      // import * as ns from "..."
      const nsMatch = trimmed.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (nsMatch) {
        return `const ${nsMatch[1]} = ${reqExpr};`;
      }

      // import { a, b as c } from "..."
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const items = parseBindingList(trimmed.slice(1, -1));
        const destructured = items
          .map(({ imported, local }) => (imported === local ? imported : `${imported}: ${local}`))
          .join(", ");
        return `const { ${destructured} } = ${reqExpr};`;
      }

      // import def, { a, b } from "..."
      const mixedMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s*,\s*\{([\s\S]*)\}$/);
      if (mixedMatch) {
        const defName = mixedMatch[1];
        const items = parseBindingList(mixedMatch[2]);
        const destructured = items
          .map(({ imported, local }) => (imported === local ? imported : `${imported}: ${local}`))
          .join(", ");
        const tmp = `__mod_${defName}`;
        return `const ${tmp} = ${reqExpr}; const ${defName} = ${tmp} && ${tmp}.__esModule ? ${tmp}.default : ${tmp}; const { ${destructured} } = ${tmp};`;
      }

      // import def from "..."
      if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) {
        const tmp = `__mod_${trimmed}`;
        return `const ${tmp} = ${reqExpr}; const ${trimmed} = ${tmp} && ${tmp}.__esModule ? ${tmp}.default : ${tmp};`;
      }

      throw new Error(`[obsidian-plugin build] 不支持的 import 语法（${moduleId}）：${trimmed}`);
    },
  );

  // 副作用导入：import "./foo.js";
  transformed = transformed.replace(/^import\s+["']([^"']+)["'];?/gm, (_full, specifier) => {
    return `${resolveImportCall(specifier)};`;
  });

  // 2. 重导出：export * from "./x.js";
  transformed = transformed.replace(/^export\s+\*\s+from\s+["']([^"']+)["'];?/gm, (_full, specifier) => {
    return `Object.assign(exports, ${resolveImportCall(specifier)});`;
  });

  // 3. 重导出：export { a, b as c } from "./x.js";
  transformed = transformed.replace(
    /^export\s+\{([\s\S]*?)\}\s+from\s+["']([^"']+)["'];?/gm,
    (_full, list, specifier) => {
      const items = parseBindingList(list);
      const tmp = `__reexp_${Math.random().toString(36).slice(2, 8)}`;
      const assigns = items.map(({ imported, local }) => `exports.${local} = ${tmp}.${imported};`).join(" ");
      return `const ${tmp} = ${resolveImportCall(specifier)}; ${assigns}`;
    },
  );

  // 4. export default class Name / export default function name
  transformed = transformed.replace(
    /^export\s+default\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm,
    (_full, kind, name) => {
      trailingExports.push(`exports.default = ${name};`);
      return `${kind} ${name}`;
    },
  );

  // 5. export default <expression>
  transformed = transformed.replace(/^export\s+default\s+/gm, "exports.default = ");

  // 6. export async function / export function / export class
  transformed = transformed.replace(
    /^export\s+(async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm,
    (_full, kind, name) => {
      trailingExports.push(`exports.${name} = ${name};`);
      return `${kind} ${name}`;
    },
  );

  // 7. export const / let / var NAME
  transformed = transformed.replace(
    /^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (_full, decl, name) => {
      trailingExports.push(`exports.${name} = ${name};`);
      return `${decl} ${name}`;
    },
  );

  // 8. export { a, b as c };
  transformed = transformed.replace(/^export\s+\{([\s\S]*?)\};?/gm, (_full, list) => {
    const items = parseBindingList(list);
    return items.map(({ imported, local }) => `exports.${local} = ${imported};`).join("\n");
  });

  if (trailingExports.length > 0) {
    transformed = `${transformed}\n${trailingExports.join("\n")}\n`;
  }

  return transformed;
}

const moduleEntries = [];
for (const [moduleId, jsCode] of esmModules.entries()) {
  const cjsBody = transformEsmToCjsBody(jsCode, moduleId);
  moduleEntries.push(
    `  ${JSON.stringify(moduleId)}: function(exports, __require, module) {\n"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n${cjsBody}\n  }`,
  );
}

const bundle = `/* 同砚（Inkmate）Obsidian 插件 CommonJS 打包产物 — 由 scripts/build.mjs 零外部依赖构建 */
"use strict";

const __inkmateModules = {
${moduleEntries.join(",\n")}
};

const __inkmateCache = Object.create(null);

function __inkmateRequire(id) {
  if (__inkmateCache[id]) return __inkmateCache[id].exports;
  const factory = __inkmateModules[id];
  if (!factory) {
    throw new Error("[inkmate-obsidian-plugin] Unknown internal module: " + id);
  }
  const mod = { exports: {} };
  __inkmateCache[id] = mod;
  factory(mod.exports, __inkmateRequire, mod);
  return mod.exports;
}

const __entry = __inkmateRequire("./main.js");
module.exports = __entry.default || __entry;
if (typeof module.exports === "function" || (typeof module.exports === "object" && module.exports !== null)) {
  Object.defineProperty(module.exports, "__esModule", { value: true });
  module.exports.default = __entry.default || __entry;
}
`;

// 构建期语法自检：确保生成的 CommonJS 产物能被 Electron/Obsidian 的函数包装器无误解析
new Function("require", "exports", "module", bundle);

writeFileSync(path.join(distDir, "main.js"), bundle, "utf8");

// 复制插件清单与样式表到 dist/，方便直接将 dist/ 整体复制到 .obsidian/plugins/inkmate-sync/
for (const asset of ["manifest.json", "versions.json", "styles.css"]) {
  copyFileSync(path.join(root, asset), path.join(distDir, asset));
}

console.log(
  `[obsidian-plugin] built dist/main.js (${bundle.length} bytes) & dist/esm/ (${tsFiles.length} modules) successfully`,
);

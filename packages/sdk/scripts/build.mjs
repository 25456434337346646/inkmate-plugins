import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const srcDir = path.join(root, "src");
const distDir = path.join(root, "dist");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

for (const name of readdirSync(srcDir)) {
  if (!name.endsWith(".ts")) continue;
  const source = readFileSync(path.join(srcDir, name), "utf8");
  const js = stripTypeScriptTypes(source, { mode: "transform" });
  const base = name.slice(0, -3);
  writeFileSync(path.join(distDir, `${base}.js`), js, "utf8");
  writeFileSync(path.join(distDir, `${base}.d.ts`), source, "utf8");
}

console.log("[sdk] built dist/ successfully");

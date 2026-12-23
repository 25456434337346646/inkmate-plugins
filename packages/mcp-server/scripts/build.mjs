import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const outJs = path.join(distDir, `${base}.js`);
  writeFileSync(outJs, js, "utf8");
  writeFileSync(path.join(distDir, `${base}.d.ts`), source, "utf8");
  if (base === "cli") {
    chmodSync(outJs, 0o755);
  }
}

// 在 monorepo 零外网安装场景下，确保 workspace 包 @inkmate/sdk 可被 Node ESM 解析。
const repoRoot = path.resolve(root, "..", "..");
const sdkPkgDir = path.join(repoRoot, "packages", "sdk");
const scopeNodeModules = path.join(repoRoot, "node_modules", "@inkmate");
const sdkLinkPath = path.join(scopeNodeModules, "sdk");
if (existsSync(path.join(sdkPkgDir, "package.json")) && !existsSync(sdkLinkPath)) {
  mkdirSync(scopeNodeModules, { recursive: true });
  const relTarget = path.relative(scopeNodeModules, sdkPkgDir);
  symlinkSync(relTarget, sdkLinkPath, process.platform === "win32" ? "junction" : "dir");
}

console.log("[mcp-server] built dist/ successfully");

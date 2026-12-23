// Node.js 专用：自动发现本机同砚（Electron）桌面端 local-bridge.json。

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DesktopBridgeInfo } from "./types.js";

function candidateDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const explicit = env.TIKU_DATA_DIR?.trim() || env.SJEP_DATA_DIR?.trim();
  if (explicit) dirs.push(path.resolve(explicit));

  const home = os.homedir();
  if (process.platform === "darwin") {
    dirs.push(path.join(home, "Library", "Application Support", "题库", "data"));
    dirs.push(path.join(home, "Library", "Application Support", "SJEP题库", "data"));
  } else if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    dirs.push(path.join(appData, "题库", "data"));
    dirs.push(path.join(appData, "SJEP题库", "data"));
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
    dirs.push(path.join(xdg, "题库", "data"));
    dirs.push(path.join(xdg, "SJEP题库", "data"));
  }
  return dirs;
}

export function discoverDesktopBridge(opts: { bridgeFile?: string; env?: NodeJS.ProcessEnv } = {}): DesktopBridgeInfo | null {
  const candidates = opts.bridgeFile
    ? [path.resolve(opts.bridgeFile)]
    : candidateDataDirs(opts.env).map((dir) => path.join(dir, "local-bridge.json"));

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<DesktopBridgeInfo>;
      if (
        typeof parsed.api_base === "string" &&
        parsed.api_base.startsWith("http://127.0.0.1:") &&
        typeof parsed.token === "string" &&
        parsed.token.length >= 16 &&
        typeof parsed.port === "number"
      ) {
        return {
          version: parsed.version ?? 1,
          pid: parsed.pid ?? 0,
          port: parsed.port,
          api_base: parsed.api_base,
          token: parsed.token,
          started_at: parsed.started_at ?? "",
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveInkmateConnectionFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl: string; token: string; mode: "remote" | "desktop" } | null {
  const baseUrl = (env.INKMATE_BASE_URL ?? "").trim();
  const token = (env.INKMATE_TOKEN ?? "").trim();
  if (baseUrl && token) {
    return { baseUrl: baseUrl.replace(/\/+$/, ""), token, mode: "remote" };
  }
  const bridge = discoverDesktopBridge({ bridgeFile: env.INKMATE_BRIDGE_FILE, env });
  if (bridge) {
    return { baseUrl: bridge.api_base, token: bridge.token, mode: "desktop" };
  }
  return null;
}

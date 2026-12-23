#!/usr/bin/env node
// @inkmate/mcp-server 命令行入口：自动通过环境变量（PAT）或本机同砚桌面端 local-bridge.json 建立连接。

import { InkmateClient } from "@inkmate/sdk";
import { resolveInkmateConnectionFromEnv } from "@inkmate/sdk/node";
import { DEFAULT_SERVER_INFO, InkmateMcpServer, startHttpServer, startStdioServer } from "./server.js";

interface CliOptions {
  http: boolean;
  port: number;
  host: string;
  baseUrl?: string;
  token?: string;
  bridgeFile?: string;
  help: boolean;
  version: boolean;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    http: false,
    port: 3846,
    host: "127.0.0.1",
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-v" || arg === "--version") {
      opts.version = true;
    } else if (arg === "--http") {
      opts.http = true;
      const next = argv[i + 1];
      if (next && /^\d+$/.test(next)) {
        const parsed = Number(next);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`无效端口号：${next}`);
        }
        opts.port = parsed;
        i += 1;
      }
    } else if (arg.startsWith("--http=")) {
      opts.http = true;
      const rawPort = arg.slice("--http=".length).trim();
      if (rawPort) {
        const parsed = Number(rawPort);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`无效端口号：${rawPort}`);
        }
        opts.port = parsed;
      }
    } else if (arg === "--port" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`无效端口号：${argv[i]}`);
      }
      opts.port = parsed;
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === "--base-url" && argv[i + 1]) {
      opts.baseUrl = argv[++i];
    } else if (arg === "--token" && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg === "--bridge-file" && argv[i + 1]) {
      opts.bridgeFile = argv[++i];
    } else {
      throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
    }
  }
  return opts;
}

function printHelp(): void {
  process.stderr.write(
    [
      `${DEFAULT_SERVER_INFO.name} v${DEFAULT_SERVER_INFO.version} — 同砚（Inkmate / tiku）官方 MCP Server`,
      "",
      "用法：",
      "  inkmate-mcp                     以默认 stdio 模式启动（适用于 Claude Desktop / Cursor / Antigravity / Codex）",
      "  inkmate-mcp --http [port]       以 Streamable HTTP 模式启动（默认 127.0.0.1:3846，端点 POST /mcp）",
      "",
      "选项：",
      "  --http [port]        启用 Streamable HTTP 服务（默认端口 3846）",
      "  --host <host>        HTTP 监听地址（默认 127.0.0.1）",
      "  --base-url <url>     同砚服务地址（覆盖 INKMATE_BASE_URL）",
      "  --token <token>      个人访问令牌 tku_...（覆盖 INKMATE_TOKEN）",
      "  --bridge-file <path> 指定桌面端 local-bridge.json 路径（覆盖 INKMATE_BRIDGE_FILE）",
      "  -v, --version        显示版本号",
      "  -h, --help           显示此帮助信息",
      "",
      "连接方式（二选一）：",
      "  1. 网站版/自部署版：设置环境变量 INKMATE_BASE_URL 与 INKMATE_TOKEN",
      "  2. Electron 桌面端：直接启动同砚桌面端即可零配置自动发现 local-bridge.json",
      "",
    ].join("\n"),
  );
}

function buildEffectiveEnv(opts: CliOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...(opts.baseUrl ? { INKMATE_BASE_URL: opts.baseUrl } : {}),
    ...(opts.token ? { INKMATE_TOKEN: opts.token } : {}),
    ...(opts.bridgeFile ? { INKMATE_BRIDGE_FILE: opts.bridgeFile } : {}),
  };
}

async function main(): Promise<void> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[inkmate-mcp] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    process.stdout.write(`${DEFAULT_SERVER_INFO.version}\n`);
    return;
  }

  const effectiveEnv = buildEffectiveEnv(opts);
  const initialConn = resolveInkmateConnectionFromEnv(effectiveEnv);
  if (initialConn) {
    const label = initialConn.mode === "desktop" ? "桌面端本机桥接" : "远程 PAT";
    process.stderr.write(`[inkmate-mcp] 已发现连接（${label}）：${initialConn.baseUrl}\n`);
  } else {
    process.stderr.write(
      "[inkmate-mcp] 尚未检测到连接配置，将在调用工具时重试发现；请设置 INKMATE_BASE_URL + INKMATE_TOKEN 或启动同砚桌面端。\n",
    );
  }

  const mcpServer = new InkmateMcpServer({
    resolveClient: () => {
      const conn = resolveInkmateConnectionFromEnv(effectiveEnv);
      if (!conn) {
        throw new Error(
          "未检测到同砚连接：请设置 INKMATE_BASE_URL 与 INKMATE_TOKEN，或先启动同砚 Electron 桌面端以生成 local-bridge.json。",
        );
      }
      return new InkmateClient({ baseUrl: conn.baseUrl, token: conn.token });
    },
  });

  if (opts.http) {
    const started = await startHttpServer(mcpServer, { host: opts.host, port: opts.port });
    process.stderr.write(`[inkmate-mcp] Streamable HTTP 已监听：${started.url}\n`);
    const shutdown = async () => {
      await started.close();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  startStdioServer(mcpServer, {
    onError: (err) => {
      process.stderr.write(`[inkmate-mcp] stdio 错误：${err.message}\n`);
    },
  });
}

void main();

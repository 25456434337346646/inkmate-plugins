// @inkmate/mcp-server 核心协议分发器：标准 JSON-RPC 2.0 MCP（2024-11-05 / 2025-03-26），
// 同时支持 stdio（行分隔 NDJSON 与 Content-Length 双帧格式）和 Streamable HTTP（POST /mcp）。

import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { InkmateClient } from "@inkmate/sdk";
import { getPrompt, hasPrompt, hasResource, listPrompts, listResources, readResource } from "./resources.js";
import { callTool, hasTool, listTools } from "./tools.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;

export const DEFAULT_SERVER_INFO = {
  name: "@inkmate/mcp-server",
  version: "0.1.0",
} as const;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface InkmateMcpServerOptions {
  client?: InkmateClient;
  resolveClient?: () => InkmateClient;
  serverInfo?: { name: string; version: string };
}

function rpcSuccess(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return MCP_PROTOCOL_VERSIONS[0];
}

export class InkmateMcpServer {
  private readonly fixedClient?: InkmateClient;
  private readonly resolveClientFn?: () => InkmateClient;
  readonly serverInfo: { name: string; version: string };

  constructor(options: InkmateMcpServerOptions = {}) {
    this.fixedClient = options.client;
    this.resolveClientFn = options.resolveClient;
    this.serverInfo = options.serverInfo ?? { ...DEFAULT_SERVER_INFO };
  }

  private getClient(): InkmateClient {
    if (this.fixedClient) return this.fixedClient;
    if (this.resolveClientFn) return this.resolveClientFn();
    throw new Error(
      "未配置同砚连接：请设置环境变量 INKMATE_BASE_URL 与 INKMATE_TOKEN（网站/自部署 PAT），或先启动同砚 Electron 桌面端以启用本机零配置直连。",
    );
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const msg = raw as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = hasId ? (msg.id as string | number | null) : null;

    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method) {
      return rpcError(id, -32600, "Invalid Request");
    }

    const method = msg.method;
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    // Notifications（无 id）按 JSON-RPC 2.0 规范静默处理、不返回响应。
    if (!hasId) {
      return null;
    }

    try {
      switch (method) {
        case "initialize": {
          const protocolVersion = negotiateProtocolVersion(params.protocolVersion);
          return rpcSuccess(id, {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: this.serverInfo,
            instructions:
              "同砚（Inkmate / tiku）MCP 服务：录题前建议先调用 inkmate_find_similar_questions 查重，写入前先用 inkmate_list_spaces / inkmate_get_catalog_tree 确认目标空间非只读。",
          });
        }

        case "ping":
          return rpcSuccess(id, {});

        case "tools/list":
          return rpcSuccess(id, { tools: listTools() });

        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          if (!name || !hasTool(name)) {
            return rpcError(id, -32602, `未知工具：${name || "(empty)"}`);
          }
          let client: InkmateClient;
          try {
            client = this.getClient();
          } catch (error) {
            return rpcSuccess(id, {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      error: "not_connected",
                      message: error instanceof Error ? error.message : String(error),
                    },
                    null,
                    2,
                  ),
                },
              ],
            });
          }
          const result = await callTool(client, name, params.arguments);
          return rpcSuccess(id, result);
        }

        case "resources/list":
          return rpcSuccess(id, { resources: listResources() });

        case "resources/templates/list":
          return rpcSuccess(id, { resourceTemplates: [] });

        case "resources/read": {
          const uri = typeof params.uri === "string" ? params.uri : "";
          if (!uri || !hasResource(uri)) {
            return rpcError(id, -32602, `未知资源 URI：${uri || "(empty)"}`);
          }
          const client = this.getClient();
          const content = await readResource(client, uri);
          return rpcSuccess(id, { contents: [content] });
        }

        case "prompts/list":
          return rpcSuccess(id, { prompts: listPrompts() });

        case "prompts/get": {
          const name = typeof params.name === "string" ? params.name : "";
          if (!name || !hasPrompt(name)) {
            return rpcError(id, -32602, `未知提示词：${name || "(empty)"}`);
          }
          try {
            const prompt = getPrompt(name, params.arguments);
            return rpcSuccess(id, prompt);
          } catch (error) {
            return rpcError(id, -32602, error instanceof Error ? error.message : String(error));
          }
        }

        default:
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      return rpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  async handlePayload(payload: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return rpcError(null, -32600, "Invalid Request");
      }
      const replies: JsonRpcResponse[] = [];
      for (const item of payload) {
        const reply = await this.handleMessage(item);
        if (reply !== null) replies.push(reply);
      }
      return replies.length > 0 ? replies : null;
    }
    return this.handleMessage(payload);
  }
}

type StdioFraming = "ndjson" | "content-length";

function encodeStdioFrame(response: JsonRpcResponse | JsonRpcResponse[], framing: StdioFraming): string {
  const json = JSON.stringify(response);
  if (framing === "content-length") {
    return `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

function findHeaderSeparator(buf: Buffer): { index: number; sepLength: number } | null {
  const crlf = buf.indexOf("\r\n\r\n");
  const lf = buf.indexOf("\n\n");
  if (crlf === -1 && lf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    return { index: crlf, sepLength: 4 };
  }
  return { index: lf, sepLength: 2 };
}

function trimLeadingAsciiWhitespace(buf: Buffer): Buffer {
  let offset = 0;
  while (offset < buf.length) {
    const ch = buf[offset];
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      offset += 1;
    } else {
      break;
    }
  }
  return offset === 0 ? buf : buf.subarray(offset);
}

export interface StdioTransportOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  onError?: (error: Error) => void;
}

export function startStdioServer(
  mcpServer: InkmateMcpServer,
  options: StdioTransportOptions = {},
): { close: () => void } {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let buffer = Buffer.alloc(0);
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  const enqueuePayload = (rawText: string, framing: StdioFraming) => {
    queue = queue
      .then(async () => {
        if (closed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          output.write(encodeStdioFrame(rpcError(null, -32700, "Parse error"), framing));
          return;
        }
        const reply = await mcpServer.handlePayload(parsed);
        if (reply !== null && !closed) {
          output.write(encodeStdioFrame(reply, framing));
        }
      })
      .catch((error: unknown) => {
        if (options.onError) {
          options.onError(error instanceof Error ? error : new Error(String(error)));
        }
      });
  };

  const drainBuffer = (flushRemainder: boolean) => {
    while (buffer.length > 0) {
      buffer = trimLeadingAsciiWhitespace(buffer);
      if (buffer.length === 0) break;

      const firstByte = buffer[0];
      // JSON 对象/数组开头 → 行分隔 NDJSON 帧。
      if (firstByte === 0x7b || firstByte === 0x5b) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) {
          if (!flushRemainder) break;
          const rawLine = buffer.toString("utf8").trim();
          buffer = Buffer.alloc(0);
          if (rawLine) enqueuePayload(rawLine, "ndjson");
          break;
        }
        const rawLine = buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "").trim();
        buffer = buffer.subarray(nl + 1);
        if (rawLine) enqueuePayload(rawLine, "ndjson");
        continue;
      }

      // Content-Length 帧头解析（兼容 LSP/部分 MCP 客户端）。
      const probe = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii").toLowerCase();
      const maybeHeader =
        probe.startsWith("content-length:") ||
        probe.startsWith("content-type:") ||
        "content-length:".startsWith(probe) ||
        "content-type:".startsWith(probe);

      if (maybeHeader) {
        const sep = findHeaderSeparator(buffer);
        if (!sep) {
          if (flushRemainder) {
            buffer = Buffer.alloc(0);
            enqueuePayload("{invalid", "content-length");
          }
          break;
        }
        const headerText = buffer.subarray(0, sep.index).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(sep.index + sep.sepLength);
          output.write(encodeStdioFrame(rpcError(null, -32700, "Missing Content-Length header"), "content-length"));
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = sep.index + sep.sepLength;
        const frameEnd = bodyStart + contentLength;
        if (buffer.length < frameEnd) {
          if (flushRemainder) {
            buffer = Buffer.alloc(0);
            output.write(encodeStdioFrame(rpcError(null, -32700, "Truncated Content-Length frame"), "content-length"));
          }
          break;
        }
        const rawJson = buffer.subarray(bodyStart, frameEnd).toString("utf8");
        buffer = buffer.subarray(frameEnd);
        enqueuePayload(rawJson, "content-length");
        continue;
      }

      // 其余无法识别的首行直接按行消费并报 Parse error，避免卡死缓冲。
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) {
        if (!flushRemainder) break;
        const garbage = buffer.toString("utf8").trim();
        buffer = Buffer.alloc(0);
        if (garbage) enqueuePayload(garbage, "ndjson");
        break;
      }
      const garbage = buffer.subarray(0, nl).toString("utf8").trim();
      buffer = buffer.subarray(nl + 1);
      if (garbage) enqueuePayload(garbage, "ndjson");
    }
  };

  const onData = (chunk: Buffer | string) => {
    const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    buffer = buffer.length === 0 ? piece : Buffer.concat([buffer, piece]);
    drainBuffer(false);
  };

  const onEnd = () => {
    drainBuffer(true);
  };

  input.on("data", onData);
  input.on("end", onEnd);

  return {
    close: () => {
      closed = true;
      input.off("data", onData);
      input.off("end", onEnd);
    },
  };
}

export interface HttpTransportOptions {
  host?: string;
  port?: number;
  endpoint?: string;
  maxBodyBytes?: number;
}

export interface StartedHttpServer {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

function setCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

function readHttpBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function containsInitialize(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.some((item) => item && typeof item === "object" && (item as Record<string, unknown>).method === "initialize");
  }
  return Boolean(payload && typeof payload === "object" && (payload as Record<string, unknown>).method === "initialize");
}

export async function startHttpServer(
  mcpServer: InkmateMcpServer,
  options: HttpTransportOptions = {},
): Promise<StartedHttpServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3846;
  const endpoint = options.endpoint ?? "/mcp";
  const maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  const sessions = new Set<string>();

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          server: mcpServer.serverInfo,
          protocolVersions: MCP_PROTOCOL_VERSIONS,
          endpoint,
        }),
      );
      return;
    }

    if (reqUrl.pathname !== endpoint) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "not_found", message: `请向 POST ${endpoint} 发送 MCP JSON-RPC 请求` }));
      return;
    }

    if (method === "DELETE") {
      const sessionId = req.headers["mcp-session-id"];
      if (typeof sessionId === "string" && sessionId) {
        sessions.delete(sessionId);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET") {
      res.writeHead(405, {
        Allow: "POST, DELETE, OPTIONS",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify({ error: "method_not_allowed", message: "本服务仅提供 Streamable HTTP POST /mcp 接口" }));
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE, OPTIONS" });
      res.end();
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readHttpBody(req, maxBodyBytes);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "BODY_TOO_LARGE";
      res.writeHead(tooLarge ? 413 : 400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(rpcError(null, -32700, tooLarge ? "Payload too large" : "Failed to read request body")));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(rpcError(null, -32700, "Parse error")));
      return;
    }

    const incomingSession = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
    let sessionId = incomingSession;
    if (containsInitialize(parsed)) {
      sessionId = randomUUID();
      sessions.add(sessionId);
    } else if (sessionId) {
      sessions.add(sessionId);
    }

    if (sessionId) {
      res.setHeader("Mcp-Session-Id", sessionId);
    }

    const reply = await mcpServer.handlePayload(parsed);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    const accept = String(req.headers.accept ?? "").toLowerCase();
    const sseOnly = accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");
    if (sseOnly) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(reply));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;

  return {
    server,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}${endpoint}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

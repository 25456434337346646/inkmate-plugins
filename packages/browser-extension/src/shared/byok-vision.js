// Mode B（BYOK）：纯客户端直连用户自带第三方视觉大模型 API（OpenAI 兼容 Chat Completions）。
//
// 安全与隐私红线：
// 1. 请求由扩展后台 Service Worker 直接发往用户配置的第三方 Base URL；
// 2. 绝不经由同砚（tiku）服务器中转、代理或上报用户的 apiKey 与截图；
// 3. 当提供 inkmateBaseUrl 时，主动阻止将 BYOK 目标误配为同砚自身域名（防止密钥误发）。

import { normalizeDifficulty, normalizeOptionText, normalizeQuestionType } from "./client.js";

export const BYOK_PROVIDER_PRESETS = Object.freeze([
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    note: "支持 gpt-4o / gpt-4o-mini 等视觉模型",
  },
  {
    id: "gemini",
    label: "Google Gemini (OpenAI 兼容)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    note: "使用 Google AI Studio API Key（OpenAI 兼容端点）",
  },
  {
    id: "qwen",
    label: "通义千问 (DashScope)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-vl-max-latest",
    note: "阿里云百炼视觉模型兼容接口",
  },
  {
    id: "deepseek",
    label: "DeepSeek / 兼容中转",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    note: "请填写支持图像输入的多模态模型名称（如通过中转调用视觉模型）",
  },
  {
    id: "custom",
    label: "自定义 OpenAI 兼容接口",
    baseUrl: "",
    model: "",
    note: "支持任意 OpenAI Chat Completions 兼容端点（含本机 Ollama / vLLM）",
  },
]);

export const DEFAULT_BYOK_SYSTEM_PROMPT = [
  "你是精准的学科题目录入与结构化提取助手。",
  "请仔细阅读用户提供的题目截图，准确识别题干、选项、参考答案（若图中出现）、解析（若图中出现）、题型、预估难度与知识点标签。",
  "严格遵守以下格式要求：",
  "1. 只输出一个合法的 JSON 对象，不要附加任何解释文字或 Markdown 围栏之外的说明。",
  "2. 所有数学、物理、化学公式必须使用标准 LaTeX：行内公式用 $...$，独立块级公式用 $$...$$；普通英文单词、日期与货币金额不要套公式。",
  "3. JSON 字段结构必须严格为：",
  '   {"type":"single|multiple|judge|blank|proof|calc|answer","stem":"...","options":["选项A正文","选项B正文"],"answer":"...","analysis":"...","difficulty":3,"knowledge":["知识点1","知识点2"]}',
  "4. options 数组中不要包含 A. / B. / (A) 等选项编号前缀，非选择题请返回空数组 []。",
  "5. 图中未出现的答案或解析请保留为空字符串 \"\"，切勿编造图中不存在的内容；difficulty 取 1 到 5 的整数。",
].join("\n");

/**
 * 将用户填写的 Base URL 规范化为 OpenAI 兼容的 `/chat/completions` 完整端点地址。
 */
export function resolveChatCompletionsUrl(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) {
    throw new Error("请先填写第三方视觉 API 的 Base URL");
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`第三方 API Base URL 格式无效：${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("第三方 API Base URL 必须使用 https:// 或 http:// 协议");
  }

  const pathname = url.pathname.replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(pathname)) {
    url.pathname = pathname;
  } else if (/\/(v\d+(?:beta\d*)?|openai|compatible-mode\/v\d+)$/i.test(pathname)) {
    url.pathname = `${pathname}/chat/completions`;
  } else if (!pathname || pathname === "/") {
    url.pathname = "/v1/chat/completions";
  } else {
    url.pathname = `${pathname}/v1/chat/completions`;
  }
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * 防御性隔离守卫：确保 BYOK 第三方请求目标与同砚（tiku）服务端来源彻底隔离。
 */
export function assertNotInkmateOrigin(targetUrl, inkmateBaseUrl) {
  if (!inkmateBaseUrl) return;
  try {
    const target = new URL(targetUrl);
    const inkmate = new URL(inkmateBaseUrl);
    if (target.origin === inkmate.origin) {
      throw new Error(
        "安全拦截：第三方视觉 API 地址与同砚服务地址相同。为保护您的第三方 API Key，本模式严禁向同砚服务器发送自带密钥！",
      );
    }
  } catch (error) {
    if (error?.message?.startsWith("安全拦截")) throw error;
  }
}

/**
 * 兼容标准 JSON 响应与部分中转强制返回的 SSE（text/event-stream）响应，提取模型输出文本。
 */
export function extractChatCompletionText(rawBody) {
  const trimmed = String(rawBody || "").trim();
  if (!trimmed) {
    throw new Error("第三方视觉 API 返回了空响应");
  }

  const readContent = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
        .join("");
    }
    return "";
  };

  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    const errMsg = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message;
    if (errMsg) throw new Error(errMsg);
    const choice = parsed?.choices?.[0];
    const refusal = choice?.message?.refusal || choice?.delta?.refusal;
    if (typeof refusal === "string" && refusal.trim()) {
      throw new Error(`模型拒绝识别：${refusal.trim()}`);
    }
    return readContent(choice?.message?.content ?? choice?.delta?.content);
  }

  // SSE 流式回包拼接（兼容部分强制流式的 OneAPI / NewAPI 中转）
  let combined = "";
  let chunkCount = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const payload = JSON.parse(data);
      const errMsg = typeof payload?.error === "string" ? payload.error : payload?.error?.message;
      if (errMsg) throw new Error(errMsg);
      const choice = payload?.choices?.[0];
      const delta = readContent(choice?.delta?.content ?? choice?.message?.content);
      if (delta) combined += delta;
      chunkCount += 1;
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
  }
  if (chunkCount === 0) {
    throw new Error(`第三方视觉 API 返回了无法解析的内容：${trimmed.slice(0, 180)}`);
  }
  return combined;
}

/**
 * 从模型输出文本中提取结构化题目草稿 JSON，并规范化为同砚字段格式。
 */
export function parseByokDraftJson(rawText) {
  const text = String(rawText || "").trim();
  if (!text) {
    throw new Error("第三方视觉模型未返回任何文本内容");
  }

  let candidate = text;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced?.[1]) {
    candidate = fenced[1].trim();
  }

  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    // 兜底：若模型未遵循 JSON 格式，仍将原文放入题干，不丢用户截图识别成果
    return {
      type: "answer",
      stem: text,
      options: [],
      answer: "",
      analysis: "",
      difficulty: 3,
      knowledge: [],
      parsedAsFallback: true,
    };
  }

  // 兼容返回 { questions: [...] } 的响应形状
  const item =
    Array.isArray(parsed?.questions) && parsed.questions.length > 0 ? parsed.questions[0] : parsed;

  const options = Array.isArray(item?.options)
    ? item.options.map(normalizeOptionText).filter(Boolean)
    : [];
  const knowledge = Array.isArray(item?.knowledge)
    ? item.knowledge.map((k) => String(k || "").trim()).filter(Boolean)
    : typeof item?.knowledge === "string"
      ? item.knowledge
          .split(/[,，、;；]/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  return {
    type: normalizeQuestionType(item?.type, options.length),
    stem: typeof item?.stem === "string" ? item.stem.trim() : "",
    options,
    answer: typeof item?.answer === "string" ? item.answer.trim() : "",
    analysis: typeof item?.analysis === "string" ? item.analysis.trim() : "",
    difficulty: normalizeDifficulty(item?.difficulty),
    knowledge,
    parsedAsFallback: false,
  };
}

/**
 * 直接向用户配置的第三方 OpenAI 兼容视觉接口发起识题请求（绝不经过同砚服务器）。
 */
export async function recognizeQuestionWithByok({
  baseUrl,
  apiKey,
  model,
  customPrompt = "",
  imageDataUrl,
  inkmateBaseUrl = "",
  fetchImpl,
  timeoutMs = 60_000,
}) {
  const cleanKey = String(apiKey || "").trim();
  const cleanModel = String(model || "").trim();
  if (!cleanKey) {
    throw new Error("未配置第三方 API Key，请先在「设置 → 自带第三方 API」中填写（仅存本机）");
  }
  if (!cleanModel) {
    throw new Error("未配置第三方视觉模型名称（Model）");
  }
  if (!imageDataUrl || !String(imageDataUrl).startsWith("data:image/")) {
    throw new Error("缺少有效的题目截图数据");
  }

  const endpoint = resolveChatCompletionsUrl(baseUrl);
  assertNotInkmateOrigin(endpoint, inkmateBaseUrl);

  const fn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const extraPrompt = String(customPrompt || "").trim();
  const systemPrompt = extraPrompt
    ? `${DEFAULT_BYOK_SYSTEM_PROMPT}\n\n用户附加要求：\n${extraPrompt}`
    : DEFAULT_BYOK_SYSTEM_PROMPT;

  const requestBody = {
    model: cleanModel,
    temperature: 0.1,
    messages: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "请识别这张题目截图并严格按指定 JSON 字段结构输出（数学公式用 $...$ 或 $$...$$）。",
          },
          {
            type: "image_url",
            image_url: { url: imageDataUrl },
          },
        ],
      },
    ],
  };

  try {
    const response = await fn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    const rawBody = await response.text();
    if (!response.ok) {
      let detail = rawBody.slice(0, 240);
      try {
        const parsedErr = JSON.parse(rawBody);
        detail = parsedErr?.error?.message || parsedErr?.message || detail;
      } catch {
        // 使用原始截断文本
      }
      throw new Error(`第三方视觉接口返回错误（HTTP ${response.status}）：${detail}`);
    }

    const rawText = extractChatCompletionText(rawBody);
    const draft = parseByokDraftJson(rawText);
    return {
      draft,
      rawText,
      model: cleanModel,
      providerOrigin: new URL(endpoint).origin,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`第三方视觉接口请求超时（>${Math.round(timeoutMs / 1000)}s）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 直接测试第三方 OpenAI 兼容接口连通性（纯客户端直连，绝不经过同砚服务器）。
 */
export async function testByokConnection({
  baseUrl,
  apiKey,
  model,
  inkmateBaseUrl = "",
  fetchImpl,
  timeoutMs = 20_000,
}) {
  const cleanKey = String(apiKey || "").trim();
  const cleanModel = String(model || "").trim();
  if (!cleanKey) throw new Error("请先填写第三方 API Key");
  if (!cleanModel) throw new Error("请先填写模型名称（Model）");

  const endpoint = resolveChatCompletionsUrl(baseUrl);
  assertNotInkmateOrigin(endpoint, inkmateBaseUrl);

  const fn = fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      body: JSON.stringify({
        model: cleanModel,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: "user", content: "Reply with OK only." }],
      }),
      signal: controller.signal,
    });
    const rawBody = await response.text();
    if (!response.ok) {
      let detail = rawBody.slice(0, 200);
      try {
        const parsedErr = JSON.parse(rawBody);
        detail = parsedErr?.error?.message || parsedErr?.message || detail;
      } catch {
        // ignore
      }
      throw new Error(`连接失败（HTTP ${response.status}）：${detail}`);
    }
    const preview = extractChatCompletionText(rawBody).trim();
    return {
      ok: true,
      model: cleanModel,
      providerOrigin: new URL(endpoint).origin,
      latencyMs: Date.now() - startedAt,
      preview: preview.slice(0, 80),
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error("测试超时，请检查第三方 Base URL 与网络代理");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

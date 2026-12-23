// 开放 API 错误封装与中文友好提示。

const CODE_MESSAGES: Record<string, string> = {
  invalid_token: "令牌无效、已过期或已吊销，请重新生成或重新登录同砚",
  insufficient_scope: "当前令牌缺少该操作所需权限，请在同砚个人中心勾选对应权限重新生成",
  rate_limited: "请求过于频繁或已达今日配额，请稍后再试",
  not_found: "目标空间、目录或题目不存在，或当前账号无权访问",
  readonly_space: "目标空间为只读或公开空间，无法写入",
  insufficient_credits: "同砚账号点数不足，请前往同砚充值或在插件中切换自带第三方识图引擎",
  invalid_request: "请求参数不完整或格式有误",
  invalid_image: "图片格式不受支持或体积超出限制",
};

export class InkmateApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly scope?: string;
  readonly retryAfter?: number;

  constructor(input: {
    status: number;
    code: string;
    message?: string;
    scope?: string;
    retryAfter?: number;
  }) {
    const fallback = CODE_MESSAGES[input.code] ?? `请求失败（HTTP ${input.status}）`;
    super(input.message || fallback);
    this.name = "InkmateApiError";
    this.status = input.status;
    this.code = input.code;
    this.scope = input.scope;
    this.retryAfter = input.retryAfter;
  }
}

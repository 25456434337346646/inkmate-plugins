"""纯 Python 标准库实现的同砚（Inkmate）Open API v1 HTTP 客户端。"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterator

CODE_MESSAGES: dict[str, str] = {
    "invalid_token": "令牌无效、已过期或已吊销，请前往同砚「个人中心 → 账号安全 → 个人访问令牌」重新生成",
    "insufficient_scope": "当前令牌缺少所需权限，请在同砚个人中心使用「Anki 同步插件」预设重新生成令牌",
    "rate_limited": "请求过于频繁或已达今日配额，请稍后再试",
    "not_found": "目标空间、题单、知识卡片或题目不存在，或当前账号无权访问",
    "readonly_space": "目标空间为只读或公开空间，无法写入",
    "insufficient_credits": "同砚账号点数不足",
    "invalid_request": "请求参数不完整或格式有误",
    "invalid_input": "请求参数不完整或格式有误",
    "invalid_image": "图片格式不受支持或体积超出限制",
    "network_error": "无法连接到同砚服务器，请检查站点地址与网络连接",
    "timeout": "连接同砚服务器超时，请检查网络状况或增大超时时间",
}

_RETRYABLE_STATUSES = frozenset({429, 502, 503, 504})


class InkmateApiError(Exception):
    """同砚 Open API v1 错误封装，附带中文友好提示。"""

    def __init__(
        self,
        *,
        status: int,
        code: str,
        message: str | None = None,
        scope: str | None = None,
        retry_after: float | None = None,
    ) -> None:
        self.status = status
        self.code = code
        self.scope = scope
        self.retry_after = retry_after

        base_msg = message or CODE_MESSAGES.get(code) or f"请求失败（HTTP {status}）"
        if code == "insufficient_scope" and scope and scope not in base_msg:
            base_msg = f"{base_msg}（缺少权限：{scope}）"
        if code == "rate_limited" and retry_after is not None and retry_after > 0:
            base_msg = f"{base_msg}（建议 {int(retry_after)} 秒后重试）"
        self.message = base_msg
        super().__init__(base_msg)


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    try:
        value = float(header_value.strip())
        return value if value >= 0 else None
    except ValueError:
        return None


def _is_same_origin(url_a: str, url_b: str) -> bool:
    pa = urllib.parse.urlsplit(url_a)
    pb = urllib.parse.urlsplit(url_b)
    if not pa.scheme or not pb.scheme:
        return False
    port_a = pa.port or (443 if pa.scheme.lower() == "https" else 80)
    port_b = pb.port or (443 if pb.scheme.lower() == "https" else 80)
    return (
        pa.scheme.lower() == pb.scheme.lower()
        and (pa.hostname or "").lower() == (pb.hostname or "").lower()
        and port_a == port_b
    )


def discover_desktop_bridge() -> dict[str, Any] | None:
    """尝试探测本机同砚桌面端（Electron）生成的 local-bridge.json。"""
    candidates: list[Path] = []
    env_file = os.environ.get("INKMATE_DESKTOP_BRIDGE_FILE")
    if env_file:
        candidates.append(Path(env_file))

    home = Path.home()
    appdata = os.environ.get("APPDATA")
    if appdata:
        candidates.append(Path(appdata) / "Inkmate" / "local-bridge.json")
        candidates.append(Path(appdata) / "tiku" / "local-bridge.json")
    candidates.extend(
        [
            home / "Library" / "Application Support" / "Inkmate" / "local-bridge.json",
            home / ".config" / "Inkmate" / "local-bridge.json",
            home / ".inkmate" / "local-bridge.json",
        ]
    )

    for path in candidates:
        try:
            if not path.is_file():
                continue
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and raw.get("api_base") and raw.get("token"):
                return raw
        except (OSError, ValueError):
            continue
    return None


class InkmateClient:
    """同砚 Open API v1 客户端（零第三方依赖，仅用 Python 标准库）。"""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 30.0,
        max_retries: int = 2,
        retry_backoff: float = 0.5,
        user_agent: str = "Inkmate-Anki-Addon/0.1.0",
    ) -> None:
        cleaned = (base_url or "").strip().rstrip("/")
        if not cleaned:
            raise ValueError("站点地址 base_url 不能为空")
        if not cleaned.startswith(("http://", "https://")):
            cleaned = f"https://{cleaned}"
        self.base_url = cleaned
        self.token = (token or "").strip()
        self.timeout = max(1.0, float(timeout))
        self.max_retries = max(0, int(max_retries))
        self.retry_backoff = max(0.0, float(retry_backoff))
        self.user_agent = user_agent

    def _build_url(self, path: str, query: dict[str, Any] | None = None) -> str:
        rel = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{rel}"
        if query:
            pairs: list[tuple[str, str]] = []
            for key, value in query.items():
                if value is None or value == "":
                    continue
                if isinstance(value, bool):
                    pairs.append((key, "1" if value else "0"))
                else:
                    pairs.append((key, str(value)))
            if pairs:
                url = f"{url}?{urllib.parse.urlencode(pairs)}"
        return url

    def _headers(self, *, include_auth: bool = True, content_type: str | None = None) -> dict[str, str]:
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "application/json",
        }
        if include_auth and self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        if content_type:
            headers["Content-Type"] = content_type
        return headers

    def _request_raw(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str],
        data: bytes | None = None,
        retryable: bool = False,
    ) -> tuple[bytes, dict[str, str]]:
        attempts = self.max_retries + 1 if retryable else 1
        last_error: Exception | None = None

        for attempt in range(attempts):
            req = urllib.request.Request(url=url, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    body = resp.read()
                    resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                    return body, resp_headers
            except urllib.error.HTTPError as exc:
                status = int(exc.code)
                retry_after = _parse_retry_after(exc.headers.get("Retry-After") if exc.headers else None)
                raw_body = b""
                try:
                    raw_body = exc.read()
                except Exception:
                    pass

                if retryable and status in _RETRYABLE_STATUSES and attempt + 1 < attempts:
                    wait = min(retry_after, 5.0) if retry_after is not None else self.retry_backoff * (2**attempt)
                    if wait > 0:
                        time.sleep(wait)
                    continue

                parsed: dict[str, Any] = {}
                if raw_body:
                    text = raw_body.decode("utf-8", errors="replace").strip()
                    if text:
                        try:
                            obj = json.loads(text)
                            if isinstance(obj, dict):
                                parsed = obj
                        except ValueError:
                            parsed = {"error_description": text}

                code = str(parsed.get("error") or parsed.get("code") or self._default_code_for_status(status))
                desc = parsed.get("error_description") or parsed.get("message")
                if not isinstance(desc, str) or not desc.strip():
                    desc = None
                scope = parsed.get("scope") if isinstance(parsed.get("scope"), str) else None
                raise InkmateApiError(
                    status=status,
                    code=code,
                    message=desc,
                    scope=scope,
                    retry_after=retry_after,
                ) from exc
            except TimeoutError as exc:
                last_error = exc
                if retryable and attempt + 1 < attempts:
                    time.sleep(self.retry_backoff * (2**attempt))
                    continue
                raise InkmateApiError(status=0, code="timeout") from exc
            except urllib.error.URLError as exc:
                last_error = exc
                is_timeout = isinstance(exc.reason, TimeoutError) or "timed out" in str(exc.reason).lower()
                if retryable and attempt + 1 < attempts:
                    time.sleep(self.retry_backoff * (2**attempt))
                    continue
                if is_timeout:
                    raise InkmateApiError(status=0, code="timeout") from exc
                raise InkmateApiError(
                    status=0,
                    code="network_error",
                    message=f"{CODE_MESSAGES['network_error']}（{exc.reason}）",
                ) from exc

        raise InkmateApiError(status=0, code="network_error", message=str(last_error or "网络请求失败"))

    @staticmethod
    def _default_code_for_status(status: int) -> str:
        if status == 401:
            return "invalid_token"
        if status == 403:
            return "insufficient_scope"
        if status == 404:
            return "not_found"
        if status == 429:
            return "rate_limited"
        if status == 400:
            return "invalid_request"
        return "request_failed"

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        body: Any | None = None,
    ) -> dict[str, Any]:
        if not self.token:
            raise InkmateApiError(
                status=401,
                code="invalid_token",
                message="尚未配置同砚个人访问令牌（tku_），请先在「同砚同步设置」中填写",
            )
        url = self._build_url(path, query)
        payload: bytes | None = None
        content_type: str | None = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            content_type = "application/json; charset=utf-8"
        raw, _ = self._request_raw(
            method,
            url,
            headers=self._headers(include_auth=True, content_type=content_type),
            data=payload,
            retryable=(method.upper() == "GET"),
        )
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            raise InkmateApiError(
                status=502,
                code="invalid_response",
                message="同砚服务器返回了无法解析的 JSON 数据，请确认站点地址正确",
            ) from exc
        if not isinstance(data, dict):
            return {"data": data}
        return data

    # --- Open API v1 方法 ---

    def get_me(self) -> dict[str, Any]:
        """校验令牌并获取当前登录用户信息。"""
        data = self._request_json("GET", "/api/open/v1/me")
        user = data.get("user")
        return user if isinstance(user, dict) else data

    def list_spaces(self) -> list[dict[str, Any]]:
        """获取当前令牌可见的全部题库空间。"""
        data = self._request_json("GET", "/api/open/v1/spaces")
        items = data.get("items")
        return items if isinstance(items, list) else []

    def list_favorites(
        self,
        *,
        kind: str | None = None,
        include_questions: bool = True,
    ) -> list[dict[str, Any]]:
        """读取错题本与我的收藏（kind='wrong' | 'favorite' | None）。"""
        query: dict[str, Any] = {}
        if kind:
            query["kind"] = kind
        if include_questions:
            query["include_questions"] = "1"
        data = self._request_json("GET", "/api/open/v1/practice/favorites", query=query)
        items = data.get("items")
        return items if isinstance(items, list) else []

    def get_question(self, question_id: int) -> dict[str, Any]:
        """读取单道题目详情。"""
        data = self._request_json("GET", f"/api/open/v1/questions/{int(question_id)}")
        question = data.get("question")
        return question if isinstance(question, dict) else data

    def list_topic_lists(self, space_id: int) -> list[dict[str, Any]]:
        """列出指定空间中的专题题单摘要。"""
        data = self._request_json(
            "GET",
            "/api/open/v1/topic-lists",
            query={"space_id": int(space_id)},
        )
        items = data.get("items")
        return items if isinstance(items, list) else []

    def get_topic_list(self, topic_list_id: int) -> dict[str, Any]:
        """读取单个专题题单详情及包含的题目。"""
        data = self._request_json("GET", f"/api/open/v1/topic-lists/{int(topic_list_id)}")
        detail = data.get("topic_list")
        return detail if isinstance(detail, dict) else data

    def list_knowledge_cards(
        self,
        *,
        space_id: int | None = None,
        page: int = 1,
        page_size: int = 50,
    ) -> dict[str, Any]:
        """分页读取知识卡片列表（匹配后端 space_id + pageSize 查询参数）。"""
        query: dict[str, Any] = {
            "page": max(1, int(page)),
            "pageSize": max(1, min(100, int(page_size))),
        }
        if space_id is not None:
            query["space_id"] = int(space_id)
        return self._request_json("GET", "/api/open/v1/knowledge", query=query)

    def iter_knowledge_cards(
        self,
        *,
        space_id: int | None = None,
        page_size: int = 50,
    ) -> Iterator[dict[str, Any]]:
        """自动翻页遍历指定空间或全部可见空间的知识卡片摘要。"""
        page = 1
        seen_ids: set[int] = set()
        while True:
            resp = self.list_knowledge_cards(space_id=space_id, page=page, page_size=page_size)
            items = resp.get("items")
            if not isinstance(items, list) or not items:
                break
            yielded_in_page = 0
            for item in items:
                if not isinstance(item, dict):
                    continue
                cid = item.get("id")
                if isinstance(cid, int):
                    if cid in seen_ids:
                        continue
                    seen_ids.add(cid)
                yielded_in_page += 1
                yield item
            total = resp.get("total")
            effective_page_size = resp.get("page_size") or page_size
            if yielded_in_page == 0:
                break
            if isinstance(total, int) and page * int(effective_page_size) >= total:
                break
            if len(items) < int(effective_page_size):
                break
            page += 1

    def get_knowledge_card(self, card_id: int) -> dict[str, Any]:
        """读取单张知识卡片详情（含 segments / prerequisites / dependents）。"""
        data = self._request_json("GET", f"/api/open/v1/knowledge/{int(card_id)}")
        card = data.get("card")
        return card if isinstance(card, dict) else data

    def list_vocab(
        self,
        *,
        updated_since: str | None = None,
        include_deleted: bool = True,
        mastered: bool | None = None,
        limit: int = 1000,
    ) -> dict[str, Any]:
        """读取云端英语生词本（支持 updated_since 增量游标与 deleted_at 墓碑）。"""
        query: dict[str, Any] = {
            "limit": max(1, int(limit)),
        }
        if updated_since:
            query["updated_since"] = updated_since
        if include_deleted:
            query["include_deleted"] = "1"
        if mastered is not None:
            query["mastered"] = "1" if mastered else "0"
        return self._request_json("GET", "/api/open/v1/practice/vocab", query=query)

    def upsert_vocab(self, payload: dict[str, Any]) -> dict[str, Any]:
        """写入或更新云端英语生词本条目（如回写 mastered: true）。"""
        data = self._request_json("PUT", "/api/open/v1/practice/vocab", body=payload)
        item = data.get("item")
        return item if isinstance(item, dict) else data

    def resolve_url(self, raw_url: str) -> str:
        """将相对路径（如 /api/images/file/...）解析为完整绝对 URL。"""
        trimmed = (raw_url or "").strip()
        if not trimmed:
            return ""
        if trimmed.startswith(("http://", "https://")):
            return trimmed
        return urllib.parse.urljoin(f"{self.base_url}/", trimmed.lstrip("/") if not trimmed.startswith("/") else trimmed)

    def download_image(self, image_url: str) -> tuple[bytes, str]:
        """下载题目或知识卡片引用的图片二进制数据。

        仅当目标 URL 与同砚站点同源（如 /api/images/file/...）时携带 Bearer 令牌，
        避免向外部图床泄漏用户凭据。
        """
        full_url = self.resolve_url(image_url)
        if not full_url.startswith(("http://", "https://")):
            raise InkmateApiError(
                status=400,
                code="invalid_image",
                message=f"不支持的图片地址：{image_url}",
            )
        same_origin = _is_same_origin(full_url, self.base_url)
        headers = {
            "User-Agent": self.user_agent,
            "Accept": "image/*,*/*;q=0.8",
        }
        if same_origin and self.token:
            headers["Authorization"] = f"Bearer {self.token}"

        raw, resp_headers = self._request_raw(
            "GET",
            full_url,
            headers=headers,
            retryable=True,
        )
        content_type = resp_headers.get("content-type", "application/octet-stream").split(";")[0].strip().lower()
        return raw, content_type

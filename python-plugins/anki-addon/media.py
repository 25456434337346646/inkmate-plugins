"""同砚题目/卡片配图下载与本地 collection.media 缓存管理器。

特性：
- 以图片二进制内容 SHA-256 前 16 位生成确定性文件名 `inkmate_<hash><ext>`，天然去重
- 本地持久化 URL → 文件名映射缓存，二次同步绝不重复下载已存在的媒体文件
- 通过 InkmateClient.download_image 自动对同砚同源图片路径（/api/images/file/...）携带 Bearer 令牌
"""

from __future__ import annotations

import hashlib
import json
import os
import urllib.parse
from pathlib import Path
from typing import Any

if __package__:
    from .client import InkmateApiError, InkmateClient
else:
    from client import InkmateApiError, InkmateClient

_CONTENT_TYPE_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
}

_ALLOWED_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"})


def _infer_extension(url: str, content_type: str) -> str:
    if content_type in _CONTENT_TYPE_EXT:
        return _CONTENT_TYPE_EXT[content_type]
    parsed_path = urllib.parse.urlsplit(url).path
    suffix = Path(parsed_path).suffix.lower()
    if suffix in _ALLOWED_EXTS:
        return ".jpg" if suffix == ".jpeg" else suffix
    return ".png"


class MediaManager:
    """下载题目/知识卡片配图到 Anki `collection.media` 并维护本地缓存。"""

    def __init__(
        self,
        media_dir: str | Path,
        client: InkmateClient,
        *,
        enabled: bool = True,
        cache_path: str | Path | None = None,
    ) -> None:
        self.media_dir = Path(media_dir)
        self.client = client
        self.enabled = enabled
        self.cache_path = Path(cache_path) if cache_path is not None else self.media_dir.parent / ".inkmate_media_cache.json"

        self.downloaded_count: int = 0
        self.cached_count: int = 0
        self.errors: list[str] = []

        self._url_to_file: dict[str, str] = self._load_cache()
        self._dirty: bool = False

    def _load_cache(self) -> dict[str, str]:
        try:
            if not self.cache_path.is_file():
                return {}
            data = json.loads(self.cache_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items() if isinstance(k, str) and isinstance(v, str)}
        except (OSError, ValueError):
            pass
        return {}

    def save_cache(self) -> None:
        """原子写回本地媒体缓存索引。"""
        if not self._dirty:
            return
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.cache_path.with_suffix(self.cache_path.suffix + ".tmp")
            tmp_path.write_text(
                json.dumps(self._url_to_file, ensure_ascii=False, indent=2, sort_keys=True),
                encoding="utf-8",
            )
            os.replace(tmp_path, self.cache_path)
            self._dirty = False
        except OSError as exc:
            self.errors.append(f"保存媒体缓存索引失败：{exc}")

    def resolve(self, raw_url: str) -> str | None:
        """解析图片引用：命中缓存直接返回本地文件名，否则下载并落盘。"""
        cleaned = (raw_url or "").strip()
        if not cleaned or cleaned.startswith("data:"):
            return None

        # 如果已经是本地 media 文件名（无斜杠且无协议），原样复用
        if "://" not in cleaned and not cleaned.startswith("/"):
            local_candidate = self.media_dir / cleaned
            if local_candidate.is_file() and local_candidate.stat().st_size > 0:
                self.cached_count += 1
                return cleaned
            return None

        if not self.enabled:
            return self.client.resolve_url(cleaned)

        full_url = self.client.resolve_url(cleaned)
        if not full_url:
            return None

        cached_name = self._url_to_file.get(full_url)
        if cached_name:
            target = self.media_dir / cached_name
            if target.is_file() and target.stat().st_size > 0:
                self.cached_count += 1
                return cached_name

        try:
            data, content_type = self.client.download_image(full_url)
        except InkmateApiError as exc:
            self.errors.append(f"图片下载失败（{cleaned}）：{exc.message}")
            return None
        except Exception as exc:
            self.errors.append(f"图片下载异常（{cleaned}）：{exc}")
            return None

        if not data:
            self.errors.append(f"图片内容为空（{cleaned}）")
            return None

        digest = hashlib.sha256(data).hexdigest()[:16]
        ext = _infer_extension(full_url, content_type)
        filename = f"inkmate_{digest}{ext}"
        target = self.media_dir / filename

        try:
            self.media_dir.mkdir(parents=True, exist_ok=True)
            if not (target.is_file() and target.stat().st_size == len(data)):
                tmp_file = target.with_suffix(target.suffix + ".tmp")
                tmp_file.write_bytes(data)
                os.replace(tmp_file, target)
            self._url_to_file[full_url] = filename
            self._dirty = True
            self.downloaded_count += 1
            return filename
        except OSError as exc:
            self.errors.append(f"写入本地图片失败（{filename}）：{exc}")
            return None

"""同砚 → Anki 幂等增量同步引擎。

支持 4 大同砚学习流：
1. 错题本 & 我的收藏 → `{deck_root}::错题本`、`{deck_root}::我的收藏`
2. 专题题单 → `{deck_root}::专题题单::<名称>`
3. 知识卡片 → `{deck_root}::知识卡片::<空间>`
4. 云端英语生词本 → `{deck_root}::英语生词本`（支持 `updated_since` 增量游标、`deleted_at` 软删除墓碑、可选掌握状态自动回写）
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

if __package__:
    from .client import InkmateApiError, InkmateClient
    from .converter import (
        format_knowledge_card_fields,
        format_question_fields,
        format_vocab_fields,
    )
    from .media import MediaManager
    from .templates import (
        KNOWLEDGE_MODEL_NAME,
        QUESTION_MODEL_NAME,
        VOCAB_MODEL_NAME,
        ensure_note_types,
    )
else:
    from client import InkmateApiError, InkmateClient
    from converter import (
        format_knowledge_card_fields,
        format_question_fields,
        format_vocab_fields,
    )
    from media import MediaManager
    from templates import (
        KNOWLEDGE_MODEL_NAME,
        QUESTION_MODEL_NAME,
        VOCAB_MODEL_NAME,
        ensure_note_types,
    )

ProgressCallback = Callable[[str], None]

_VALID_DELETE_MODES = frozenset({"suspend", "tag_only", "delete"})
_TAG_BAD_CHARS = re.compile(r"[\s\"']+")


def sanitize_deck_segment(name: str, fallback: str = "未命名") -> str:
    """清理牌组名称中的 `::` 与首尾空白，避免意外拆出多余子牌组。"""
    cleaned = re.sub(r"::+", " - ", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or fallback


def sanitize_tag_segment(name: str) -> str:
    """生成合法的 Anki 标签片段（不含空格与引号）。"""
    cleaned = _TAG_BAD_CHARS.sub("_", (name or "").strip())
    cleaned = re.sub(r"::+", "_", cleaned).strip("_")
    return cleaned[:48]


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


@dataclass
class SyncConfig:
    """同步运行配置，与 config.json 字段一一对应。"""

    base_url: str
    token: str
    deck_root: str = "同砚"
    sync_wrong: bool = True
    sync_favorites: bool = True
    sync_topic_lists: bool = True
    sync_knowledge: bool = True
    sync_vocab: bool = True
    vocab_delete_mode: str = "suspend"
    sync_mastered_back: bool = False
    mastered_interval_days: int = 21
    download_media: bool = True
    request_timeout_seconds: float = 30.0
    sync_on_startup: bool = False
    space_ids: list[int] = field(default_factory=list)

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "SyncConfig":
        data = raw or {}
        mode = str(data.get("vocab_delete_mode") or "suspend").strip().lower()
        if mode not in _VALID_DELETE_MODES:
            mode = "suspend"

        raw_spaces = data.get("space_ids") or []
        parsed_spaces: list[int] = []
        if isinstance(raw_spaces, list):
            for s in raw_spaces:
                try:
                    val = int(s)
                    if val > 0:
                        parsed_spaces.append(val)
                except (TypeError, ValueError):
                    continue

        deck_root = sanitize_deck_segment(str(data.get("deck_root") or "同砚"), fallback="同砚")
        interval_days = max(1, int(data.get("mastered_interval_days", 21) or 21))
        timeout = max(5.0, float(data.get("request_timeout_seconds", 30) or 30))

        return cls(
            base_url=str(data.get("base_url") or "https://tiku.inkmate.cn").strip().rstrip("/"),
            token=str(data.get("token") or "").strip(),
            deck_root=deck_root,
            sync_wrong=bool(data.get("sync_wrong", True)),
            sync_favorites=bool(data.get("sync_favorites", True)),
            sync_topic_lists=bool(data.get("sync_topic_lists", True)),
            sync_knowledge=bool(data.get("sync_knowledge", True)),
            sync_vocab=bool(data.get("sync_vocab", True)),
            vocab_delete_mode=mode,
            sync_mastered_back=bool(data.get("sync_mastered_back", False)),
            mastered_interval_days=interval_days,
            download_media=bool(data.get("download_media", True)),
            request_timeout_seconds=timeout,
            sync_on_startup=bool(data.get("sync_on_startup", False)),
            space_ids=parsed_spaces,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "base_url": self.base_url,
            "token": self.token,
            "deck_root": self.deck_root,
            "sync_wrong": self.sync_wrong,
            "sync_favorites": self.sync_favorites,
            "sync_topic_lists": self.sync_topic_lists,
            "sync_knowledge": self.sync_knowledge,
            "sync_vocab": self.sync_vocab,
            "vocab_delete_mode": self.vocab_delete_mode,
            "sync_mastered_back": self.sync_mastered_back,
            "mastered_interval_days": self.mastered_interval_days,
            "download_media": self.download_media,
            "request_timeout_seconds": self.request_timeout_seconds,
            "sync_on_startup": self.sync_on_startup,
            "space_ids": list(self.space_ids),
        }


@dataclass
class SyncState:
    """持久化本地增量游标状态。"""

    vocab_updated_since: str | None = None
    last_sync_at: str | None = None
    synced_base_url: str | None = None

    @classmethod
    def load(cls, path: str | Path) -> "SyncState":
        p = Path(path)
        try:
            if not p.is_file():
                return cls()
            raw = json.loads(p.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                return cls()
            return cls(
                vocab_updated_since=raw.get("vocab_updated_since") if isinstance(raw.get("vocab_updated_since"), str) else None,
                last_sync_at=raw.get("last_sync_at") if isinstance(raw.get("last_sync_at"), str) else None,
                synced_base_url=raw.get("synced_base_url") if isinstance(raw.get("synced_base_url"), str) else None,
            )
        except (OSError, ValueError):
            return cls()

    def save(self, path: str | Path) -> None:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "vocab_updated_since": self.vocab_updated_since,
            "last_sync_at": self.last_sync_at,
            "synced_base_url": self.synced_base_url,
        }
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, p)


@dataclass
class StreamStats:
    """单条同步流的计数统计。"""

    created: int = 0
    updated: int = 0
    unchanged: int = 0
    deleted: int = 0


@dataclass
class SyncReport:
    """完整同步报告，用于 UI 弹窗反馈与测试断言。"""

    created: int = 0
    updated: int = 0
    unchanged: int = 0
    deleted: int = 0
    mastered_written_back: int = 0
    media_downloaded: int = 0
    media_cached: int = 0
    vocab_cursor_before: str | None = None
    vocab_cursor_after: str | None = None
    errors: list[str] = field(default_factory=list)
    streams: dict[str, StreamStats] = field(
        default_factory=lambda: {
            "wrong": StreamStats(),
            "favorites": StreamStats(),
            "topic_lists": StreamStats(),
            "knowledge": StreamStats(),
            "vocab": StreamStats(),
        }
    )

    def record(self, stream: str, action: str) -> None:
        stats = self.streams.setdefault(stream, StreamStats())
        if action == "created":
            stats.created += 1
            self.created += 1
        elif action == "updated":
            stats.updated += 1
            self.updated += 1
        elif action == "unchanged":
            stats.unchanged += 1
            self.unchanged += 1
        elif action == "deleted":
            stats.deleted += 1
            self.deleted += 1

    def to_summary_text(self) -> str:
        lines = [
            "同砚同步完成！",
            "",
            f"新增笔记：{self.created}",
            f"更新笔记：{self.updated}",
            f"无变化跳过：{self.unchanged}",
            f"归档/删除生词：{self.deleted}",
        ]
        if self.mastered_written_back:
            lines.append(f"回写已掌握生词：{self.mastered_written_back}")
        if self.media_downloaded or self.media_cached:
            lines.append(f"配图同步：新下载 {self.media_downloaded} 张，命中缓存 {self.media_cached} 张")

        stream_labels = [
            ("wrong", "错题本"),
            ("favorites", "我的收藏"),
            ("topic_lists", "专题题单"),
            ("knowledge", "知识卡片"),
            ("vocab", "英语生词本"),
        ]
        detail_lines: list[str] = []
        for key, label in stream_labels:
            st = self.streams.get(key)
            if not st:
                continue
            if st.created or st.updated or st.unchanged or st.deleted:
                detail_lines.append(
                    f"· {label}：+{st.created} 新增 / ~{st.updated} 更新 / ={st.unchanged} 跳过"
                    + (f" / -{st.deleted} 删除归档" if st.deleted else "")
                )
        if detail_lines:
            lines.append("")
            lines.extend(detail_lines)

        if self.errors:
            lines.append("")
            lines.append(f"警告与错误（共 {len(self.errors)} 条）：")
            for err in self.errors[:8]:
                lines.append(f"- {err}")
            if len(self.errors) > 8:
                lines.append(f"- …其余 {len(self.errors) - 8} 条已略去")
        return "\n".join(lines)


class AnkiCollectionAdapter:
    """屏蔽 Anki Qt5 (2.1.50+) 与 Qt6 (23.10+/24+) 集合方法差异的薄适配层。"""

    def __init__(self, col: Any) -> None:
        self.col = col

    def media_dir(self) -> Path:
        return Path(self.col.media.dir())

    def ensure_deck(self, deck_name: str) -> int:
        return int(self.col.decks.id(deck_name))

    def find_notes(self, query: str) -> list[int]:
        fn = getattr(self.col, "find_notes", None) or getattr(self.col, "findNotes")
        return list(fn(query))

    def get_note(self, nid: int) -> Any:
        fn = getattr(self.col, "get_note", None) or getattr(self.col, "getNote")
        return fn(nid)

    def new_note(self, model: Any) -> Any:
        if hasattr(self.col, "new_note"):
            return self.col.new_note(model)
        # 极老 Anki Qt5 兼容
        self.col.models.setCurrent(model)
        return self.col.newNote(forDeck=False)

    def add_note(self, note: Any, deck_id: int) -> None:
        if hasattr(self.col, "add_note"):
            self.col.add_note(note, deck_id)
        else:
            note.model()["did"] = deck_id
            self.col.addNote(note)

    def update_note(self, note: Any) -> None:
        if hasattr(self.col, "update_note"):
            self.col.update_note(note)
        else:
            note.flush()

    def remove_notes(self, nids: list[int]) -> None:
        if not nids:
            return
        fn = getattr(self.col, "remove_notes", None) or getattr(self.col, "remNotes")
        fn(nids)

    def note_cards(self, note: Any) -> list[Any]:
        return list(note.cards())

    def suspend_cards(self, cids: list[int]) -> None:
        if not cids:
            return
        fn = getattr(self.col.sched, "suspend_cards", None) or getattr(self.col.sched, "suspendCards")
        fn(cids)

    def unsuspend_cards(self, cids: list[int]) -> None:
        if not cids:
            return
        fn = getattr(self.col.sched, "unsuspend_cards", None) or getattr(self.col.sched, "unsuspendCards")
        fn(cids)

    def set_deck(self, cids: list[int], deck_id: int) -> None:
        if not cids:
            return
        if hasattr(self.col, "set_deck"):
            self.col.set_deck(cids, deck_id)
        elif hasattr(self.col.decks, "setDeck"):
            self.col.decks.setDeck(cids, deck_id)


def _merge_tags(existing_tags: list[str], managed_tags: set[str], *, remove_tags: set[str] | None = None) -> list[str]:
    """合并插件托管标签（`inkmate*`），同时完整保留用户在 Anki 内手动添加的自定义标签。"""
    remove = remove_tags or set()
    user_tags = [t for t in existing_tags if not (t == "inkmate" or t.startswith("inkmate::"))]
    merged = sorted({*user_tags, *(t for t in managed_tags if t not in remove)})
    return merged


class _QuestionAccumulator:
    """在单次同步内归并同时出现在错题本、收藏与专题题单中的同一道题目，确保 0 重复笔记。"""

    def __init__(self, question: dict[str, Any], deck_name: str, stream: str, priority: int) -> None:
        self.question = question
        self.deck_name = deck_name
        self.primary_stream = stream
        self.priority = priority
        self.managed_tags: set[str] = {"inkmate"}
        self.notes: list[str] = []

    def merge(
        self,
        question: dict[str, Any],
        *,
        deck_name: str,
        stream: str,
        priority: int,
        extra_tags: set[str],
        user_note: str = "",
    ) -> None:
        # 优先级更小的胜出（0=错题本 > 1=我的收藏 > 2=专题题单）
        if priority < self.priority:
            self.deck_name = deck_name
            self.primary_stream = stream
            self.priority = priority
        if question and len(question) >= len(self.question):
            self.question = question
        self.managed_tags.update(extra_tags)
        cleaned_note = (user_note or "").strip()
        if cleaned_note and cleaned_note not in self.notes:
            self.notes.append(cleaned_note)


class SyncEngine:
    """同砚全量/增量 Anki 同步引擎。"""

    def __init__(
        self,
        config: SyncConfig,
        *,
        client: InkmateClient | None = None,
        state_path: str | Path | None = None,
        media_cache_path: str | Path | None = None,
    ) -> None:
        self.config = config
        self.client = client or InkmateClient(
            base_url=config.base_url,
            token=config.token,
            timeout=config.request_timeout_seconds,
        )
        self.state_path = Path(state_path) if state_path is not None else None
        self.media_cache_path = Path(media_cache_path) if media_cache_path is not None else None

    def _effective_state_path(self, adapter: AnkiCollectionAdapter) -> Path:
        if self.state_path is not None:
            return self.state_path
        return adapter.media_dir().parent / ".inkmate_sync_state.json"

    def _build_uid_index(self, adapter: AnkiCollectionAdapter, model_name: str) -> dict[str, int]:
        index: dict[str, int] = {}
        for nid in adapter.find_notes(f'note:"{model_name}"'):
            note = adapter.get_note(nid)
            try:
                uid = str(note["InkmateUID"] or "").strip()
            except KeyError:
                continue
            if uid and uid not in index:
                index[uid] = nid
        return index

    def _upsert_note(
        self,
        adapter: AnkiCollectionAdapter,
        uid_index: dict[str, int],
        model: Any,
        deck_name: str,
        fields: dict[str, str],
        managed_tags: set[str],
        *,
        remove_tags: set[str] | None = None,
        unsuspend_if_revived: bool = False,
    ) -> str:
        uid = fields["InkmateUID"]
        deck_id = adapter.ensure_deck(deck_name)
        existing_nid = uid_index.get(uid)

        if existing_nid is None:
            note = adapter.new_note(model)
            for key, val in fields.items():
                if key in note:
                    note[key] = val
            note.tags = _merge_tags([], managed_tags, remove_tags=remove_tags)
            adapter.add_note(note, deck_id)
            if getattr(note, "id", None) is not None:
                uid_index[uid] = int(note.id)
            return "created"

        note = adapter.get_note(existing_nid)
        changed = False
        for key, val in fields.items():
            if key in note and note[key] != val:
                note[key] = val
                changed = True

        was_deleted_tagged = "inkmate::deleted" in note.tags
        new_tags = _merge_tags(list(note.tags), managed_tags, remove_tags=remove_tags)
        if sorted(note.tags) != new_tags:
            note.tags = new_tags
            changed = True

        if unsuspend_if_revived and was_deleted_tagged:
            cards = adapter.note_cards(note)
            suspended_cids = [c.id for c in cards if getattr(c, "queue", 0) == -1]
            if suspended_cids:
                adapter.unsuspend_cards(suspended_cids)
                changed = True

        if changed:
            adapter.update_note(note)
            return "updated"
        return "unchanged"

    def _question_tags(self, question: dict[str, Any], extra: set[str]) -> set[str]:
        tags = {"inkmate", *extra}
        for raw in question.get("tags") or []:
            seg = sanitize_tag_segment(str(raw))
            if seg:
                tags.add(f"inkmate::tag::{seg}")
        for raw in question.get("knowledge") or []:
            seg = sanitize_tag_segment(str(raw))
            if seg:
                tags.add(f"inkmate::kp::{seg}")
        return tags

    def sync(
        self,
        col: Any,
        *,
        progress_cb: ProgressCallback | None = None,
    ) -> SyncReport:
        """执行一次完整的幂等/增量同步，返回结构化 SyncReport。"""
        report = SyncReport()
        adapter = AnkiCollectionAdapter(col)
        state_file = self._effective_state_path(adapter)
        state = SyncState.load(state_file)

        # 如果切换了同砚站点地址，重置增量游标以防错漏
        if state.synced_base_url and state.synced_base_url != self.client.base_url:
            state.vocab_updated_since = None

        report.vocab_cursor_before = state.vocab_updated_since

        def notify(msg: str) -> None:
            if progress_cb:
                try:
                    progress_cb(msg)
                except Exception:
                    pass

        notify("正在初始化同砚 Anki 笔记模板…")
        models = ensure_note_types(col)
        media_mgr = MediaManager(
            adapter.media_dir(),
            self.client,
            enabled=self.config.download_media,
            cache_path=self.media_cache_path,
        )

        # 建立现有笔记 UID 索引（一次查询，避免 N 次搜索）
        q_index = self._build_uid_index(adapter, QUESTION_MODEL_NAME)
        kc_index = self._build_uid_index(adapter, KNOWLEDGE_MODEL_NAME)
        vocab_index = self._build_uid_index(adapter, VOCAB_MODEL_NAME)

        # 拉取可见空间列表（专题题单与知识卡片都需要空间元信息）
        spaces: list[dict[str, Any]] = []
        space_name_by_id: dict[int, str] = {}
        need_spaces = self.config.sync_topic_lists or self.config.sync_knowledge
        if need_spaces:
            notify("正在读取同砚空间列表…")
            try:
                all_spaces = self.client.list_spaces()
                allowed = set(self.config.space_ids)
                for sp in all_spaces:
                    if not isinstance(sp, dict) or not isinstance(sp.get("id"), int):
                        continue
                    sid = int(sp["id"])
                    space_name_by_id[sid] = str(sp.get("name") or f"空间 {sid}")
                    if not allowed or sid in allowed:
                        spaces.append(sp)
            except InkmateApiError as exc:
                if exc.status in (0, 401):
                    raise
                report.errors.append(f"读取空间列表失败：{exc.message}")

        # --- 流 1 & 2：错题本、我的收藏、专题题单（共享题目去重归并） ---
        accumulated_questions: dict[int, _QuestionAccumulator] = {}

        if self.config.sync_wrong or self.config.sync_favorites:
            notify("正在同步错题本与我的收藏…")
            req_kind: str | None = None
            if self.config.sync_wrong and not self.config.sync_favorites:
                req_kind = "wrong"
            elif self.config.sync_favorites and not self.config.sync_wrong:
                req_kind = "favorite"
            try:
                fav_items = self.client.list_favorites(kind=req_kind, include_questions=True)
                for item in fav_items:
                    if not isinstance(item, dict):
                        continue
                    kind = str(item.get("kind") or "")
                    if kind == "wrong" and not self.config.sync_wrong:
                        continue
                    if kind == "favorite" and not self.config.sync_favorites:
                        continue
                    if kind not in ("wrong", "favorite"):
                        continue

                    question = item.get("question")
                    qid = item.get("question_id")
                    if not isinstance(question, dict) and isinstance(qid, int):
                        try:
                            question = self.client.get_question(qid)
                        except InkmateApiError as exc:
                            report.errors.append(f"拉取题目 #{qid} 失败：{exc.message}")
                            continue
                    if not isinstance(question, dict) or not isinstance(question.get("id"), int):
                        continue

                    q_id = int(question["id"])
                    if kind == "wrong":
                        deck_name = f"{self.config.deck_root}::错题本"
                        stream_key = "wrong"
                        prio = 0
                        tag = "inkmate::wrong"
                    else:
                        deck_name = f"{self.config.deck_root}::我的收藏"
                        stream_key = "favorites"
                        prio = 1
                        tag = "inkmate::favorite"

                    note_text = str(item.get("note") or "").strip()
                    note_labeled = f"【{'错题笔记' if kind == 'wrong' else '收藏备注'}】{note_text}" if note_text else ""
                    q_tags = self._question_tags(question, {tag})

                    acc = accumulated_questions.get(q_id)
                    if acc is None:
                        acc = _QuestionAccumulator(question, deck_name, stream_key, prio)
                        acc.merge(
                            question,
                            deck_name=deck_name,
                            stream=stream_key,
                            priority=prio,
                            extra_tags=q_tags,
                            user_note=note_labeled,
                        )
                        accumulated_questions[q_id] = acc
                    else:
                        acc.merge(
                            question,
                            deck_name=deck_name,
                            stream=stream_key,
                            priority=prio,
                            extra_tags=q_tags,
                            user_note=note_labeled,
                        )
            except InkmateApiError as exc:
                if exc.status in (0, 401):
                    raise
                report.errors.append(f"同步错题本/收藏失败：{exc.message}")

        if self.config.sync_topic_lists:
            notify("正在同步专题题单…")
            for sp in spaces:
                sid = int(sp["id"])
                try:
                    topic_lists = self.client.list_topic_lists(sid)
                except InkmateApiError as exc:
                    if exc.status in (0, 401):
                        raise
                    report.errors.append(f"读取空间「{space_name_by_id.get(sid, sid)}」专题题单失败：{exc.message}")
                    continue

                for tl in topic_lists:
                    if not isinstance(tl, dict) or not isinstance(tl.get("id"), int):
                        continue
                    tl_id = int(tl["id"])
                    try:
                        detail = self.client.get_topic_list(tl_id)
                    except InkmateApiError as exc:
                        if exc.status in (0, 401):
                            raise
                        report.errors.append(f"读取专题题单 #{tl_id} 失败：{exc.message}")
                        continue

                    tl_name = sanitize_deck_segment(str(detail.get("name") or tl.get("name") or f"题单 {tl_id}"))
                    deck_name = f"{self.config.deck_root}::专题题单::{tl_name}"
                    tl_tag = f"inkmate::topic::{sanitize_tag_segment(tl_name)}"
                    groups_by_id = {
                        int(g["id"]): str(g.get("name") or "").strip()
                        for g in (detail.get("groups") or [])
                        if isinstance(g, dict) and isinstance(g.get("id"), int)
                    }

                    for item in detail.get("items") or []:
                        if not isinstance(item, dict):
                            continue
                        question = item.get("question")
                        if not isinstance(question, dict) or not isinstance(question.get("id"), int):
                            continue
                        q_id = int(question["id"])
                        extra_tags = {tl_tag}
                        gid = item.get("group_id")
                        if isinstance(gid, int) and groups_by_id.get(gid):
                            g_seg = sanitize_tag_segment(groups_by_id[gid])
                            if g_seg:
                                extra_tags.add(f"inkmate::group::{g_seg}")
                        q_tags = self._question_tags(question, extra_tags)

                        acc = accumulated_questions.get(q_id)
                        if acc is None:
                            acc = _QuestionAccumulator(question, deck_name, "topic_lists", 2)
                            acc.merge(
                                question,
                                deck_name=deck_name,
                                stream="topic_lists",
                                priority=2,
                                extra_tags=q_tags,
                            )
                            accumulated_questions[q_id] = acc
                        else:
                            acc.merge(
                                question,
                                deck_name=deck_name,
                                stream="topic_lists",
                                priority=2,
                                extra_tags=q_tags,
                            )

        # 写入全部归并后的题目笔记
        if accumulated_questions:
            notify(f"正在写入 {len(accumulated_questions)} 道同砚题目…")
            q_model = models[QUESTION_MODEL_NAME]
            for q_id in sorted(accumulated_questions):
                acc = accumulated_questions[q_id]
                fields = format_question_fields(
                    acc.question,
                    base_url=self.client.base_url,
                    user_note="\n\n".join(acc.notes),
                    media_resolver=media_mgr.resolve,
                )
                action = self._upsert_note(
                    adapter,
                    q_index,
                    q_model,
                    acc.deck_name,
                    fields,
                    acc.managed_tags,
                )
                report.record(acc.primary_stream, action)

        # --- 流 3：知识卡片 ---
        if self.config.sync_knowledge:
            notify("正在同步知识卡片…")
            kc_model = models[KNOWLEDGE_MODEL_NAME]
            seen_card_ids: set[int] = set()
            target_space_ids: list[int | None] = [int(sp["id"]) for sp in spaces] if spaces else [None]

            for sid in target_space_ids:
                try:
                    summaries = list(self.client.iter_knowledge_cards(space_id=sid, page_size=50))
                except InkmateApiError as exc:
                    if exc.status in (0, 401):
                        raise
                    report.errors.append(f"读取知识卡片列表失败：{exc.message}")
                    continue

                for summary in summaries:
                    cid = summary.get("id")
                    if not isinstance(cid, int) or cid in seen_card_ids:
                        continue
                    seen_card_ids.add(cid)
                    try:
                        card = self.client.get_knowledge_card(cid)
                    except InkmateApiError as exc:
                        if exc.status in (0, 401):
                            raise
                        report.errors.append(f"读取知识卡片 #{cid} 失败：{exc.message}")
                        continue

                    card_sid = card.get("space_id") if isinstance(card.get("space_id"), int) else sid
                    sp_name = space_name_by_id.get(card_sid, "默认空间") if isinstance(card_sid, int) else "默认空间"
                    safe_sp = sanitize_deck_segment(sp_name, fallback="默认空间")
                    deck_name = f"{self.config.deck_root}::知识卡片::{safe_sp}"

                    fields = format_knowledge_card_fields(
                        card,
                        base_url=self.client.base_url,
                        space_name=sp_name,
                        media_resolver=media_mgr.resolve,
                    )
                    kc_tags = {"inkmate", "inkmate::knowledge"}
                    kind_seg = sanitize_tag_segment(str(card.get("kind") or ""))
                    if kind_seg:
                        kc_tags.add(f"inkmate::kind::{kind_seg}")
                    kp_seg = sanitize_tag_segment(str(card.get("kp_name") or ""))
                    if kp_seg:
                        kc_tags.add(f"inkmate::kp::{kp_seg}")

                    action = self._upsert_note(
                        adapter,
                        kc_index,
                        kc_model,
                        deck_name,
                        fields,
                        kc_tags,
                    )
                    report.record("knowledge", action)

        # --- 流 4：云端英语生词本（增量游标 + deleted_at 墓碑 + 可选掌握回写） ---
        if self.config.sync_vocab:
            notify("正在增量同步云端英语生词本…")
            self._sync_vocab_stream(
                adapter=adapter,
                vocab_model=models[VOCAB_MODEL_NAME],
                vocab_index=vocab_index,
                state=state,
                report=report,
            )

        # 保存媒体缓存与增量游标状态
        media_mgr.save_cache()
        report.media_downloaded = media_mgr.downloaded_count
        report.media_cached = media_mgr.cached_count
        report.errors.extend(media_mgr.errors)

        state.last_sync_at = _utc_now_iso()
        state.synced_base_url = self.client.base_url
        try:
            state.save(state_file)
        except OSError as exc:
            report.errors.append(f"保存本地同步状态失败：{exc}")

        report.vocab_cursor_after = state.vocab_updated_since
        notify("同步完成")
        return report

    def _sync_vocab_stream(
        self,
        *,
        adapter: AnkiCollectionAdapter,
        vocab_model: Any,
        vocab_index: dict[str, int],
        state: SyncState,
        report: SyncReport,
    ) -> None:
        vocab_deck = f"{self.config.deck_root}::英语生词本"

        try:
            resp = self.client.list_vocab(
                updated_since=state.vocab_updated_since,
                include_deleted=True,
                limit=1000,
            )
        except InkmateApiError as exc:
            if exc.status in (0, 401):
                raise
            report.errors.append(f"同步英语生词本失败：{exc.message}")
            return

        items = resp.get("items") if isinstance(resp.get("items"), list) else []
        server_time = resp.get("server_time") if isinstance(resp.get("server_time"), str) else None
        max_updated_at = server_time

        for entry in items:
            if not isinstance(entry, dict):
                continue
            headword = str(entry.get("headword") or "").strip().lower()
            if not headword:
                continue

            item_updated = entry.get("updated_at")
            if isinstance(item_updated, str) and item_updated:
                if not max_updated_at or item_updated > max_updated_at:
                    max_updated_at = item_updated

            uid = f"vocab:{headword}"
            deleted_at = entry.get("deleted_at")

            if deleted_at:
                # 软删除墓碑处理
                existing_nid = vocab_index.get(uid)
                if existing_nid is None:
                    continue
                if self.config.vocab_delete_mode == "delete":
                    adapter.remove_notes([existing_nid])
                    vocab_index.pop(uid, None)
                    report.record("vocab", "deleted")
                else:
                    note = adapter.get_note(existing_nid)
                    changed = False
                    if "inkmate::deleted" not in note.tags:
                        note.tags = sorted({*note.tags, "inkmate::deleted"})
                        changed = True
                    if self.config.vocab_delete_mode == "suspend":
                        cards = adapter.note_cards(note)
                        active_cids = [c.id for c in cards if getattr(c, "queue", 0) != -1]
                        if active_cids:
                            adapter.suspend_cards(active_cids)
                            changed = True
                    if changed:
                        adapter.update_note(note)
                        report.record("vocab", "deleted")
                    else:
                        report.record("vocab", "unchanged")
                continue

            # 正常（或重新收藏复活的）生词条目
            fields = format_vocab_fields(entry, base_url=self.client.base_url)
            managed_tags = {"inkmate", "inkmate::vocab"}
            if bool(entry.get("mastered")):
                managed_tags.add("inkmate::mastered")
            for lv in entry.get("level_tags") or []:
                seg = sanitize_tag_segment(str(lv))
                if seg:
                    managed_tags.add(f"inkmate::level::{seg}")

            action = self._upsert_note(
                adapter,
                vocab_index,
                vocab_model,
                vocab_deck,
                fields,
                managed_tags,
                remove_tags={"inkmate::deleted"},
                unsuspend_if_revived=True,
            )
            report.record("vocab", action)

        # 推进增量游标（仅在拉取成功后）
        if max_updated_at:
            state.vocab_updated_since = max_updated_at

        # 可选：将 Anki 中复习间隔已达阈值的生词自动回写为云端 mastered: true
        if self.config.sync_mastered_back:
            self._push_mastered_vocab(adapter=adapter, vocab_index=vocab_index, report=report)

    def _push_mastered_vocab(
        self,
        *,
        adapter: AnkiCollectionAdapter,
        vocab_index: dict[str, int],
        report: SyncReport,
    ) -> None:
        threshold = max(1, int(self.config.mastered_interval_days))

        for uid, nid in sorted(vocab_index.items()):
            note = adapter.get_note(nid)
            tags = set(note.tags)
            if "inkmate::deleted" in tags or "inkmate::mastered" in tags:
                continue
            if str(note["Mastered"] if "Mastered" in note else "").strip() == "1":
                continue

            cards = adapter.note_cards(note)
            if not cards:
                continue
            non_suspended = [c for c in cards if getattr(c, "queue", 0) != -1]
            if not non_suspended:
                continue
            if not all(int(getattr(c, "ivl", 0) or 0) >= threshold for c in non_suspended):
                continue

            headword = str(note["Headword"] if "Headword" in note else "").strip().lower()
            if not headword and uid.startswith("vocab:"):
                headword = uid[len("vocab:") :]
            word = str(note["Word"] if "Word" in note else headword).strip() or headword
            meaning_zh = str(note["MeaningZh"] if "MeaningZh" in note else "").strip()

            if not headword or not meaning_zh:
                report.errors.append(f"跳过掌握回写（{headword or uid}）：缺少中文释义字段")
                continue

            try:
                saved = self.client.upsert_vocab(
                    {
                        "headword": headword,
                        "word": word,
                        "meaning_zh": meaning_zh,
                        "mastered": True,
                    }
                )
            except InkmateApiError as exc:
                if exc.status in (0, 401):
                    raise
                report.errors.append(f"回写生词「{word}」掌握状态失败：{exc.message}")
                continue

            if "Mastered" in note:
                note["Mastered"] = "1"
            if isinstance(saved, dict) and saved.get("updated_at") and "UpdatedAt" in note:
                note["UpdatedAt"] = str(saved["updated_at"])
            note.tags = sorted({*note.tags, "inkmate::mastered"})
            adapter.update_note(note)
            report.mastered_written_back += 1

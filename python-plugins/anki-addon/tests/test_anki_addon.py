"""同砚 Anki 同步插件综合单元测试套件。

使用真实本地 `http.server.ThreadingHTTPServer` 模拟同砚 Open API v1 全部端点，
配合内存版 `MockAnkiCollection` 验证：
1. Markdown + LaTeX → Anki HTML / MathJax 转换（含同砚富文本原语、选项、一材多题与防 XSS）
2. 4 大同砚学习流全量同步（错题本、我的收藏、专题题单、知识卡片分页、云端英语生词本）
3. 同源图片 Bearer 下载、确定性内容哈希命名与本地零重复下载缓存
4. 幂等二次同步（0 重复建卡、0 冗余写入、完整保留用户自定义 Anki 标签）
5. 云端英语生词本 `updated_since` 增量游标、`deleted_at` 三种墓碑策略（suspend / tag_only / delete）与删后重收复活
6. 英语生词掌握状态自动回写（`sync_mastered_back` → `PUT /api/open/v1/practice/vocab`）
7. 错误处理中文提示、无 `aqt` 安全降级导入与 `.ankiaddon` 打包校验
"""

from __future__ import annotations

import ast
import copy
import hashlib
import importlib.util
import json
import sys
import tempfile
import threading
import unittest
import urllib.parse
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ADDON_DIR = Path(__file__).resolve().parent.parent
if str(ADDON_DIR) not in sys.path:
    sys.path.insert(0, str(ADDON_DIR))

from client import InkmateApiError, InkmateClient  # noqa: E402
from converter import (  # noqa: E402
    convert_markdown_to_anki_html,
    format_options_html,
    format_question_fields,
)
from media import MediaManager  # noqa: E402
from sync_engine import SyncConfig, SyncEngine, SyncState  # noqa: E402
from templates import (  # noqa: E402
    KNOWLEDGE_MODEL_NAME,
    QUESTION_MODEL_NAME,
    VOCAB_MODEL_NAME,
)

# 合法最小 1x1 PNG 样本（两份不同内容 + 一份重复内容验证内容哈希去重）
PNG_BYTES_A = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc`\x00\x00"
    b"\x00\x02\x00\x01\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
)
PNG_BYTES_B = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x02\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
    b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
)


# ---------------------------------------------------------------------------
# 内存版 Anki Collection 模拟器（同时覆盖 Qt6 snake_case 接口与基本查询）
# ---------------------------------------------------------------------------


class MockCard:
    def __init__(self, card_id: int, note_id: int, did: int) -> None:
        self.id = card_id
        self.nid = note_id
        self.did = did
        self.queue = 0  # -1 表示已暂停
        self.ivl = 0  # 复习间隔（天）


class MockNote:
    def __init__(self, model: dict[str, Any]) -> None:
        self.id: int | None = None
        self._model = model
        self._fields: dict[str, str] = {f["name"]: "" for f in model["flds"]}
        self.tags: list[str] = []
        self._col: MockAnkiCollection | None = None

    def model(self) -> dict[str, Any]:
        return self._model

    def __contains__(self, key: str) -> bool:
        return key in self._fields

    def __getitem__(self, key: str) -> str:
        return self._fields[key]

    def __setitem__(self, key: str, value: str) -> None:
        if key not in self._fields:
            raise KeyError(key)
        self._fields[key] = value

    def cards(self) -> list[MockCard]:
        if self._col is None or self.id is None:
            return []
        return [c for c in self._col._cards.values() if c.nid == self.id]


class MockModelsManager:
    def __init__(self) -> None:
        self._by_name: dict[str, dict[str, Any]] = {}
        self._next_id = 100

    def by_name(self, name: str) -> dict[str, Any] | None:
        return self._by_name.get(name)

    def new(self, name: str) -> dict[str, Any]:
        self._next_id += 1
        return {"id": self._next_id, "name": name, "flds": [], "tmpls": [], "css": "", "sortf": 0}

    def new_field(self, name: str) -> dict[str, Any]:
        return {"name": name}

    def add_field(self, model: dict[str, Any], field: dict[str, Any]) -> None:
        model["flds"].append(field)

    def new_template(self, name: str) -> dict[str, Any]:
        return {"name": name, "qfmt": "", "afmt": ""}

    def add_template(self, model: dict[str, Any], tmpl: dict[str, Any]) -> None:
        model["tmpls"].append(tmpl)

    def add(self, model: dict[str, Any]) -> None:
        self._by_name[model["name"]] = model

    def save(self, model: dict[str, Any]) -> None:
        self._by_name[model["name"]] = model


class MockDecksManager:
    def __init__(self) -> None:
        self._name_to_id: dict[str, int] = {"Default": 1}
        self._id_to_name: dict[int, str] = {1: "Default"}
        self._next_id = 2

    def id(self, name: str) -> int:
        if name not in self._name_to_id:
            did = self._next_id
            self._next_id += 1
            self._name_to_id[name] = did
            self._id_to_name[did] = name
        return self._name_to_id[name]

    def name(self, did: int) -> str:
        return self._id_to_name[did]


class MockMediaManager:
    def __init__(self, media_dir: Path) -> None:
        self._dir = media_dir
        self._dir.mkdir(parents=True, exist_ok=True)

    def dir(self) -> str:
        return str(self._dir)


class MockSched:
    def __init__(self, col: "MockAnkiCollection") -> None:
        self._col = col

    def suspend_cards(self, cids: list[int]) -> None:
        for cid in cids:
            if cid in self._col._cards:
                self._col._cards[cid].queue = -1

    def unsuspend_cards(self, cids: list[int]) -> None:
        for cid in cids:
            if cid in self._col._cards and self._col._cards[cid].queue == -1:
                self._col._cards[cid].queue = 0


class MockAnkiCollection:
    def __init__(self, media_dir: Path) -> None:
        self.models = MockModelsManager()
        self.decks = MockDecksManager()
        self.media = MockMediaManager(media_dir)
        self.sched = MockSched(self)
        self._notes: dict[int, MockNote] = {}
        self._cards: dict[int, MockCard] = {}
        self._next_nid = 1
        self._next_cid = 1
        self.update_note_calls = 0

    def new_note(self, model: dict[str, Any]) -> MockNote:
        return MockNote(model)

    def add_note(self, note: MockNote, deck_id: int) -> None:
        nid = self._next_nid
        self._next_nid += 1
        note.id = nid
        note._col = self
        self._notes[nid] = note

        cid = self._next_cid
        self._next_cid += 1
        self._cards[cid] = MockCard(cid, nid, deck_id)

    def get_note(self, nid: int) -> MockNote:
        return self._notes[nid]

    def update_note(self, note: MockNote) -> None:
        assert note.id is not None and note.id in self._notes
        self.update_note_calls += 1

    def remove_notes(self, nids: list[int]) -> None:
        for nid in nids:
            self._notes.pop(nid, None)
            to_del = [cid for cid, c in self._cards.items() if c.nid == nid]
            for cid in to_del:
                self._cards.pop(cid, None)

    def find_notes(self, query: str) -> list[int]:
        q = query.strip()
        if q.startswith('note:"') and q.endswith('"'):
            model_name = q[len('note:"') : -1]
            return [nid for nid, n in self._notes.items() if n.model()["name"] == model_name]
        return list(self._notes.keys())

    def note_by_uid(self, uid: str) -> MockNote | None:
        for note in self._notes.values():
            if "InkmateUID" in note and note["InkmateUID"] == uid:
                return note
        return None

    def deck_name_for_uid(self, uid: str) -> str | None:
        note = self.note_by_uid(uid)
        if note is None:
            return None
        cards = note.cards()
        if not cards:
            return None
        return self.decks.name(cards[0].did)


# ---------------------------------------------------------------------------
# 真实本地 HTTP Mock 服务器（模拟同砚 Open API v1 完整契约）
# ---------------------------------------------------------------------------


class MockInkmateState:
    def __init__(self, valid_token: str = "tku_test_valid_token") -> None:
        self.valid_token = valid_token
        self.insufficient_scope_token = "tku_readonly_token"
        self.requests: list[dict[str, Any]] = []
        self.image_hits: dict[str, int] = {}
        self.vocab_puts: list[dict[str, Any]] = []

        self.spaces: list[dict[str, Any]] = [
            {
                "id": 1,
                "name": "高中数学",
                "is_public": False,
                "readonly": False,
                "domain_profile_key": "math",
                "sort": 1,
                "created_at": "2026-01-01T00:00:00.000Z",
            },
            {
                "id": 2,
                "name": "高中英语",
                "is_public": False,
                "readonly": False,
                "domain_profile_key": "english",
                "sort": 2,
                "created_at": "2026-01-02T00:00:00.000Z",
            },
        ]

        self.questions: dict[int, dict[str, Any]] = {
            101: {
                "id": 101,
                "catalog_id": 10,
                "type": "single_choice",
                "type_label": "单选题",
                "numbering_mode": "grouped",
                "sub_questions": [],
                "difficulty": 4,
                "title": "导数极值判定",
                "number": "1",
                "year": 2025,
                "stem": "已知函数 $f(x) = x^3 - 3x$，且满足 ~~关键条件 $x < 2$~~，如下图所示：\n\n![函数图像](/api/images/file/func1.png){width=60% align=center}",
                "options": ["A. 极大值点为 $x = -1$", "B. 极小值点为 $x = -1$", "无极值点", "极值点为 $x = 0$"],
                "answer": "A",
                "analysis": "求导得：$$f'(x) = 3x^2 - 3 = 3(x-1)(x+1)$$令 $f'(x) = 0$ 得极值点。",
                "analysis_methods": ["利用单调区间列表法可快速验证。"],
                "extra_blocks": {"hint": "注意检验导数两侧异号！"},
                "translation": "",
                "source": "2025 新课标I卷",
                "region": "全国",
                "tags": ["高频错题"],
                "knowledge": ["导数与极值"],
                "created_at": "2026-01-10T08:00:00.000Z",
                "updated_at": "2026-01-10T09:00:00.000Z",
            },
            102: {
                "id": 102,
                "catalog_id": 11,
                "type": "fill",
                "type_label": "填空题",
                "numbering_mode": "grouped",
                "sub_questions": [],
                "difficulty": 3,
                "title": "文言虚词",
                "number": "2",
                "year": 2024,
                "stem": "分析句中 ==之== 字用法，并补全横线 ____ 与带号挖空 __1__。",
                "options": [],
                "answer": "结构助词，译为“的”",
                "analysis": "参见 ++重点例句++。",
                "analysis_methods": [],
                "extra_blocks": {},
                "translation": "这是一句示例译文。",
                "source": "模拟卷",
                "region": "浙江",
                "tags": ["文言文"],
                "knowledge": ["虚词"],
                "created_at": "2026-01-11T08:00:00.000Z",
                "updated_at": "2026-01-11T09:00:00.000Z",
            },
            103: {
                "id": 103,
                "catalog_id": 12,
                "type": "composite",
                "type_label": "一材多题",
                "numbering_mode": "grouped",
                "sub_questions": [
                    {
                        "id": "sub1",
                        "number": "(1)",
                        "type": "single_choice",
                        "type_label": "选择",
                        "stem": "根据材料，求 $a + b$ 的值。",
                        "options": ["$1$", "$2$"],
                        "answer": "B",
                        "analysis": "代入得 $a+b=2$。",
                    },
                    {
                        "id": "sub2",
                        "number": "(2)",
                        "type": "answer",
                        "type_label": "解答",
                        "stem": "证明 $x^2 + 1 > 0$。",
                        "options": [],
                        "answer": "略",
                        "analysis": "实数平方非负。",
                    },
                ],
                "difficulty": 5,
                "title": "压轴综合题",
                "number": "19",
                "year": 2026,
                "stem": "阅读以下材料并结合配图作答：![重复图](/api/images/file/func1_dup.png)",
                "options": [],
                "answer": "",
                "analysis": "",
                "analysis_methods": [],
                "extra_blocks": {},
                "translation": "",
                "source": "期末压轴",
                "region": "北京",
                "tags": ["压轴"],
                "knowledge": ["综合证明"],
                "created_at": "2026-01-12T08:00:00.000Z",
                "updated_at": "2026-01-12T09:00:00.000Z",
            },
        }

        # 题 101 同时在错题本与收藏中（验证去重合并）；题 102 仅在收藏中
        self.favorites: list[dict[str, Any]] = [
            {
                "id": 1,
                "question_id": 101,
                "kind": "wrong",
                "note": "漏掉检查二阶导数符号",
                "created_at": "2026-01-15T10:00:00.000Z",
                "updated_at": "2026-01-15T10:00:00.000Z",
            },
            {
                "id": 2,
                "question_id": 101,
                "kind": "favorite",
                "note": "非常经典的导数模板",
                "created_at": "2026-01-15T10:05:00.000Z",
                "updated_at": "2026-01-15T10:05:00.000Z",
            },
            {
                "id": 3,
                "question_id": 102,
                "kind": "favorite",
                "note": "考前必背",
                "created_at": "2026-01-16T10:00:00.000Z",
                "updated_at": "2026-01-16T10:00:00.000Z",
            },
        ]

        # 专题题单：包含 101（与错题本共享）与 103（一材多题）
        self.topic_lists: dict[int, dict[str, Any]] = {
            50: {
                "id": 50,
                "space_id": 1,
                "name": "导数冲刺::一轮",
                "sort": 1,
                "item_count": 2,
                "created_at": "2026-01-15T00:00:00.000Z",
                "updated_at": "2026-01-15T00:00:00.000Z",
                "groups": [{"id": 501, "name": "核心题组", "position": 0}],
                "items": [
                    {"id": 1, "group_id": 501, "question_id": 101, "position": 0},
                    {"id": 2, "group_id": 501, "question_id": 103, "position": 1},
                ],
            }
        }

        # 知识卡片（跨空间 + 含分段、关联与配图）
        self.knowledge_cards: dict[int, dict[str, Any]] = {
            201: {
                "id": 201,
                "space_id": 1,
                "catalog_id": 20,
                "title": "费马引理",
                "kind": "theorem",
                "summary": "可导函数在极值点处的导数为 $0$。",
                "kp_name": "导数应用",
                "body": "设 $f(x)$ 在 $x_0$ 处可导且取得极值，则 $f'(x_0)=0$。\n\n![示意](/api/images/file/kc_diagram.png)",
                "revision": 3,
                "segment_count": 2,
                "segments": [
                    {"id": 2, "kind": "pitfall", "title": "易错警示", "body": "导数为 0 **不是**极值点的充分条件，如 $y=x^3$。", "position": 2},
                    {"id": 1, "kind": "proof", "title": "证明思路", "body": "利用左右导数保号性。", "position": 1},
                ],
                "prerequisites": [{"id": 199, "title": "导数定义", "kind": "concept"}],
                "dependents": [{"id": 202, "title": "罗尔定理", "kind": "theorem"}],
            },
            202: {
                "id": 202,
                "space_id": 1,
                "catalog_id": 20,
                "title": "罗尔定理",
                "kind": "theorem",
                "summary": "闭区间连续、开区间可导、端点值相等。",
                "kp_name": "中值定理",
                "body": "存在 $\\xi \\in (a, b)$ 使得 $f'(\\xi) = 0$。",
                "revision": 1,
                "segment_count": 0,
                "segments": [],
                "prerequisites": [{"id": 201, "title": "费马引理", "kind": "theorem"}],
                "dependents": [],
            },
            203: {
                "id": 203,
                "space_id": 2,
                "catalog_id": 21,
                "title": "非谓语动词作状语",
                "kind": "method",
                "summary": "区分 `doing`、`done` 与 `to do` 的逻辑主语关系。",
                "kp_name": "非谓语动词",
                "body": "主动进行用 `doing`，被动完成用 `done`，目的将来用 `to do`。",
                "revision": 2,
                "segment_count": 0,
                "segments": [],
                "prerequisites": [],
                "dependents": [],
            },
        }

        # 云端英语生词本
        self.vocab_server_time = "2026-02-01T10:00:00.000Z"
        self.vocab: dict[str, dict[str, Any]] = {
            "derivative": {
                "headword": "derivative",
                "word": "derivative",
                "phonetic_uk": "/dɪˈrɪvətɪv/",
                "phonetic_us": "/dɪˈrɪvətɪv/",
                "pos": "n./adj.",
                "meaning_zh": "导数；派生物；衍生的",
                "collocations": ["first derivative", "financial derivative"],
                "level_tags": ["考研", "CET-6"],
                "context_sentence": "The derivative of a constant function is zero.",
                "ai_note": "词根 `derive`（衍生）+ `-ative`。",
                "mastered": False,
                "created_at": "2026-02-01T08:00:00.000Z",
                "updated_at": "2026-02-01T09:00:00.000Z",
                "deleted_at": None,
            },
            "ephemeral": {
                "headword": "ephemeral",
                "word": "ephemeral",
                "phonetic_uk": "/ɪˈfemərəl/",
                "phonetic_us": "/ɪˈfemərəl/",
                "pos": "adj.",
                "meaning_zh": "短暂的；转瞬即逝的",
                "collocations": ["ephemeral beauty"],
                "level_tags": ["雅思", "GRE"],
                "context_sentence": "Fame in the internet age is often ephemeral.",
                "ai_note": "词根 `ep-` + `hemera`（一天）→ 朝生暮死。",
                "mastered": False,
                "created_at": "2026-02-01T08:10:00.000Z",
                "updated_at": "2026-02-01T09:30:00.000Z",
                "deleted_at": None,
            },
        }

        # 图片存储（func1.png 与 func1_dup.png 字节内容相同，测试内容哈希去重）
        self.images: dict[str, bytes] = {
            "func1.png": PNG_BYTES_A,
            "func1_dup.png": PNG_BYTES_A,
            "kc_diagram.png": PNG_BYTES_B,
        }


def start_mock_server(state: MockInkmateState) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return  # 测试期间保持静默输出

        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> str | None:
            auth = self.headers.get("Authorization", "")
            if not auth.startswith("Bearer "):
                self._send_json(401, {"error": "invalid_token", "error_description": "缺少 Bearer 令牌"})
                return None
            token = auth[len("Bearer ") :].strip()
            if token == state.valid_token:
                return token
            if token == state.insufficient_scope_token:
                return token
            self._send_json(401, {"error": "invalid_token", "error_description": "令牌无效或已吊销"})
            return None

        def _record(self, method: str, path: str, query: dict[str, list[str]], body: Any = None) -> None:
            state.requests.append(
                {
                    "method": method,
                    "path": path,
                    "query": query,
                    "authorization": self.headers.get("Authorization"),
                    "body": body,
                }
            )

        def do_GET(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)
            self._record("GET", path, query)

            token = self._check_auth()
            if token is None:
                return

            if path == "/api/open/v1/me":
                self._send_json(200, {"user": {"id": 7, "display_name": "测试同砚同学"}})
                return

            if path == "/api/open/v1/spaces":
                self._send_json(200, {"items": state.spaces, "total": len(state.spaces)})
                return

            if path == "/api/open/v1/practice/favorites":
                kind = query.get("kind", [None])[0]
                include_q = query.get("include_questions", ["0"])[0] in ("1", "true")
                out = []
                for fav in state.favorites:
                    if kind and fav["kind"] != kind:
                        continue
                    item = copy.deepcopy(fav)
                    if include_q:
                        item["question"] = copy.deepcopy(state.questions.get(fav["question_id"]))
                    out.append(item)
                self._send_json(200, {"items": out, "total": len(out)})
                return

            if path.startswith("/api/open/v1/questions/"):
                qid = int(path.rsplit("/", 1)[-1])
                q = state.questions.get(qid)
                if not q:
                    self._send_json(404, {"error": "not_found"})
                    return
                self._send_json(200, {"question": copy.deepcopy(q)})
                return

            if path == "/api/open/v1/topic-lists":
                raw_sid = query.get("space_id", [None])[0]
                if not raw_sid:
                    self._send_json(400, {"error": "invalid_request", "error_description": "缺少 space_id"})
                    return
                sid = int(raw_sid)
                summaries = [
                    {
                        "id": tl["id"],
                        "space_id": tl["space_id"],
                        "name": tl["name"],
                        "sort": tl["sort"],
                        "item_count": len(tl["items"]),
                        "created_at": tl["created_at"],
                        "updated_at": tl["updated_at"],
                    }
                    for tl in state.topic_lists.values()
                    if tl["space_id"] == sid
                ]
                self._send_json(200, {"items": summaries, "total": len(summaries)})
                return

            if path.startswith("/api/open/v1/topic-lists/"):
                tl_id = int(path.rsplit("/", 1)[-1])
                tl = state.topic_lists.get(tl_id)
                if not tl:
                    self._send_json(404, {"error": "not_found"})
                    return
                detail = copy.deepcopy(tl)
                for it in detail["items"]:
                    it["question"] = copy.deepcopy(state.questions.get(it["question_id"]))
                self._send_json(200, {"topic_list": detail})
                return

            if path == "/api/open/v1/knowledge":
                raw_sid = query.get("space_id", [None])[0]
                page = int(query.get("page", ["1"])[0])
                # 支持分页测试（尊重后端 pageSize 参数）
                page_size = int(query.get("pageSize", ["50"])[0])
                cards = list(state.knowledge_cards.values())
                if raw_sid is not None:
                    sid = int(raw_sid)
                    cards = [c for c in cards if c["space_id"] == sid]
                # 强制每页最多返回 1 条（当 space_id=1 且总数 > 1 时）以验证多页自动翻页逻辑
                effective_size = min(page_size, 1) if raw_sid == "1" else page_size
                start = (page - 1) * effective_size
                slice_cards = cards[start : start + effective_size]
                summaries = [
                    {
                        "id": c["id"],
                        "space_id": c["space_id"],
                        "catalog_id": c["catalog_id"],
                        "title": c["title"],
                        "kind": c["kind"],
                        "summary": c["summary"],
                        "kp_name": c["kp_name"],
                        "body": c["body"],
                        "revision": c["revision"],
                        "segment_count": c["segment_count"],
                    }
                    for c in slice_cards
                ]
                self._send_json(
                    200,
                    {
                        "items": summaries,
                        "total": len(cards),
                        "page": page,
                        "page_size": effective_size,
                    },
                )
                return

            if path.startswith("/api/open/v1/knowledge/"):
                cid = int(path.rsplit("/", 1)[-1])
                card = state.knowledge_cards.get(cid)
                if not card:
                    self._send_json(404, {"error": "not_found"})
                    return
                self._send_json(200, {"card": copy.deepcopy(card)})
                return

            if path == "/api/open/v1/practice/vocab":
                updated_since = query.get("updated_since", [None])[0]
                include_deleted = query.get("include_deleted", ["0"])[0] in ("1", "true")
                out = []
                for entry in state.vocab.values():
                    if not include_deleted and entry.get("deleted_at") is not None:
                        continue
                    if updated_since and entry["updated_at"] <= updated_since:
                        continue
                    out.append(copy.deepcopy(entry))
                out.sort(key=lambda x: (x["updated_at"], x["headword"]))
                self._send_json(
                    200,
                    {
                        "items": out,
                        "total": len(out),
                        "server_time": state.vocab_server_time,
                    },
                )
                return

            if path.startswith("/api/images/file/"):
                filename = urllib.parse.unquote(path[len("/api/images/file/") :])
                state.image_hits[filename] = state.image_hits.get(filename, 0) + 1
                raw = state.images.get(filename)
                if raw is None:
                    self._send_json(404, {"error": "not_found"})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            self._send_json(404, {"error": "not_found"})

        def do_PUT(self) -> None:
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw_body = self.rfile.read(length) if length > 0 else b""
            body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
            self._record("PUT", path, urllib.parse.parse_qs(parsed.query), body=body)

            token = self._check_auth()
            if token is None:
                return
            if token == state.insufficient_scope_token:
                self._send_json(403, {"error": "insufficient_scope", "scope": "practice:write"})
                return

            if path == "/api/open/v1/practice/vocab":
                headword = str(body.get("headword") or "").strip().lower()
                meaning_zh = str(body.get("meaning_zh") or "").strip()
                if not headword or not meaning_zh:
                    self._send_json(
                        400,
                        {"error": "invalid_request", "error_description": "生词词头与中文释义均不能为空"},
                    )
                    return
                state.vocab_puts.append(copy.deepcopy(body))
                existing = state.vocab.get(headword, {"headword": headword, "word": headword})
                existing["word"] = str(body.get("word") or existing.get("word") or headword)
                existing["meaning_zh"] = meaning_zh
                if "mastered" in body:
                    existing["mastered"] = bool(body["mastered"])
                existing["deleted_at"] = None
                existing["updated_at"] = "2026-02-05T12:00:00.000Z"
                state.vocab[headword] = existing
                self._send_json(200, {"item": copy.deepcopy(existing)})
                return

            self._send_json(404, {"error": "not_found"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


# ---------------------------------------------------------------------------
# 测试用例
# ---------------------------------------------------------------------------


class TestConverter(unittest.TestCase):
    def test_latex_to_mathjax_and_rich_text(self) -> None:
        md = (
            "设 $a < b$ 且售价 \\$50，重点句：~~波浪线与 $x > 0$ 混排~~；"
            "文言：==之==；画线：++核心句++；挖空：__1__ 与 ____。\n\n"
            "$$\\int_0^1 x\\,dx = \\frac{1}{2}$$\n\n"
            "::chem-lab[锌与稀硫酸制氢气]{exp=h2-zinc}\n\n"
            "<script>alert(1)</script>"
        )
        out = convert_markdown_to_anki_html(md)

        self.assertIn(r"\(a &lt; b\)", out)
        self.assertIn("$50", out)
        self.assertIn(r'<span class="ink-wave">波浪线与 \(x &gt; 0\) 混排</span>', out)
        self.assertIn('<span class="ink-dot">之</span>', out)
        self.assertIn('<span class="ink-uline">核心句</span>', out)
        self.assertIn('<span class="ink-blank ink-blank-num">1</span>', out)
        self.assertIn('style="min-width:4ch"', out)
        self.assertIn(r"\[\int_0^1 x\,dx = \frac{1}{2}\]", out)
        self.assertIn("【化学实验】锌与稀硫酸制氢气", out)
        self.assertNotIn("<script>", out)
        self.assertIn("&lt;script&gt;", out)

    def test_options_and_sub_questions_rendering(self) -> None:
        opts_html = format_options_html(["A. $x=1$", "B、$x=2$", "$x=3$"])
        self.assertIn("A.", opts_html)
        self.assertIn("B.", opts_html)
        self.assertIn("C.", opts_html)
        self.assertIn(r"\(x=3\)", opts_html)

        state = MockInkmateState()
        fields = format_question_fields(state.questions[103], base_url="https://tiku.inkmate.cn")
        self.assertEqual(fields["InkmateUID"], "q:103")
        self.assertIn("(1)", fields["Stem"])
        self.assertIn("(2)", fields["Stem"])
        self.assertIn(r"\(a + b\)", fields["Stem"])
        self.assertIn("B", fields["Answer"])
        self.assertIn("实数平方非负", fields["Analysis"])
        self.assertEqual(fields["DeepLink"], "https://tiku.inkmate.cn/question/103")

    def test_markdown_blocks_tables_quotes_lists_and_links(self) -> None:
        md = (
            "## 结论\n\n"
            "> 引文含 **加粗** 与 *斜体* 和 [同砚](https://tiku.inkmate.cn)\n\n"
            "| 变量 | 范围 |\n"
            "| --- | --- |\n"
            "| $x$ | $x > 0$ |\n\n"
            "- 第一项\n"
            "- 第二项\n\n"
            "```python\nprint(1 < 2)\n```"
        )
        out = convert_markdown_to_anki_html(md)
        self.assertIn('<h3 class="ink-h">结论</h3>', out)
        self.assertIn('<blockquote class="ink-quote">', out)
        self.assertIn("<strong>加粗</strong>", out)
        self.assertIn("<em>斜体</em>", out)
        self.assertIn('href="https://tiku.inkmate.cn"', out)
        self.assertIn('<table class="ink-table">', out)
        self.assertIn(r"\(x &gt; 0\)", out)
        self.assertIn('<ul class="ink-list"><li>第一项</li><li>第二项</li></ul>', out)
        self.assertIn('<pre class="ink-code"><code>print(1 &lt; 2)</code></pre>', out)


class TestFullSyncWorkflow(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp_dir.name)
        self.media_dir = self.root / "collection.media"
        self.state_path = self.root / "sync_state.json"
        self.media_cache_path = self.root / "media_cache.json"

        self.server_state = MockInkmateState()
        self.server, self.base_url = start_mock_server(self.server_state)
        self.col = MockAnkiCollection(self.media_dir)

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp_dir.cleanup()

    def _make_engine(self, **overrides: Any) -> SyncEngine:
        cfg_data: dict[str, Any] = {
            "base_url": self.base_url,
            "token": self.server_state.valid_token,
            "deck_root": "同砚",
            "sync_wrong": True,
            "sync_favorites": True,
            "sync_topic_lists": True,
            "sync_knowledge": True,
            "sync_vocab": True,
            "vocab_delete_mode": "suspend",
            "sync_mastered_back": False,
            "mastered_interval_days": 21,
            "download_media": True,
        }
        cfg_data.update(overrides)
        return SyncEngine(
            SyncConfig.from_dict(cfg_data),
            state_path=self.state_path,
            media_cache_path=self.media_cache_path,
        )

    def test_full_four_stream_sync_media_and_idempotency(self) -> None:
        engine = self._make_engine()
        report1 = engine.sync(self.col)

        # 3 套笔记模板均已创建
        self.assertIsNotNone(self.col.models.by_name(QUESTION_MODEL_NAME))
        self.assertIsNotNone(self.col.models.by_name(KNOWLEDGE_MODEL_NAME))
        self.assertIsNotNone(self.col.models.by_name(VOCAB_MODEL_NAME))

        # 题目去重：101(错题+收藏+题单 → 1张), 102(收藏), 103(题单) = 3题
        # 知识卡片（含自动翻页）：201, 202, 203 = 3张
        # 英语生词：derivative, ephemeral = 2条
        self.assertEqual(report1.created, 8)
        self.assertEqual(report1.updated, 0)
        self.assertEqual(report1.deleted, 0)
        self.assertEqual(report1.errors, [])
        self.assertEqual(len(self.col._notes), 8)

        # 牌组归属验证
        self.assertEqual(self.col.deck_name_for_uid("q:101"), "同砚::错题本")
        self.assertEqual(self.col.deck_name_for_uid("q:102"), "同砚::我的收藏")
        self.assertEqual(self.col.deck_name_for_uid("q:103"), "同砚::专题题单::导数冲刺 - 一轮")
        self.assertEqual(self.col.deck_name_for_uid("kc:201"), "同砚::知识卡片::高中数学")
        self.assertEqual(self.col.deck_name_for_uid("kc:203"), "同砚::知识卡片::高中英语")
        self.assertEqual(self.col.deck_name_for_uid("vocab:derivative"), "同砚::英语生词本")

        # 共享题目 101 同时合并了错题/收藏/题单标签与双份备注
        note101 = self.col.note_by_uid("q:101")
        assert note101 is not None
        self.assertIn("inkmate::wrong", note101.tags)
        self.assertIn("inkmate::favorite", note101.tags)
        self.assertIn("inkmate::topic::导数冲刺_-_一轮", note101.tags)
        self.assertIn("漏掉检查二阶导数符号", note101["UserNote"])
        self.assertIn("非常经典的导数模板", note101["UserNote"])
        self.assertEqual(note101["DeepLink"], f"{self.base_url}/question/101")

        # 知识卡片 201 的分段应按 position 排序（证明思路在易错警示之前），并含前后置关联
        kc201 = self.col.note_by_uid("kc:201")
        assert kc201 is not None
        self.assertLess(kc201["Body"].index("证明思路"), kc201["Body"].index("易错警示"))
        self.assertIn("导数定义", kc201["Relations"])
        self.assertIn("罗尔定理", kc201["Relations"])

        # 英语生词本字段验证
        vocab_d = self.col.note_by_uid("vocab:derivative")
        assert vocab_d is not None
        self.assertEqual(vocab_d["PhoneticUK"], "/dɪˈrɪvətɪv/")
        self.assertEqual(vocab_d["POS"], "n./adj.")
        self.assertIn("first derivative", vocab_d["Collocations"])
        self.assertIn('<mark class="ink-word-hl">derivative</mark>', vocab_d["ContextSentence"])
        self.assertIn("考研", vocab_d["LevelTags"])

        # 媒体下载与内容哈希去重验证：func1.png 与 func1_dup.png 字节相同 → 磁盘只落盘 2 个内容哈希文件
        expected_hash_a = f"inkmate_{hashlib.sha256(PNG_BYTES_A).hexdigest()[:16]}.png"
        expected_hash_b = f"inkmate_{hashlib.sha256(PNG_BYTES_B).hexdigest()[:16]}.png"
        self.assertTrue((self.media_dir / expected_hash_a).is_file())
        self.assertTrue((self.media_dir / expected_hash_b).is_file())
        self.assertIn(expected_hash_a, note101["Stem"])
        self.assertIn(expected_hash_a, self.col.note_by_uid("q:103")["Stem"])  # type: ignore[index]
        self.assertIn(expected_hash_b, kc201["Body"])
        self.assertEqual(report1.media_downloaded, 3)

        # 验证图片请求携带 Bearer 认证头
        img_reqs = [r for r in self.server_state.requests if r["path"].startswith("/api/images/file/")]
        self.assertTrue(all(r["authorization"] == f"Bearer {self.server_state.valid_token}" for r in img_reqs))

        # 用户在 Anki 中手动给题目 101 加一个自定义标签，验证二次同步不会被冲掉
        note101.tags.append("我的考前复习")

        # 记录第一次同步后的图片请求次数
        hits_before_resync = dict(self.server_state.image_hits)
        updates_before = self.col.update_note_calls

        # --- 二次幂等同步 ---
        report2 = engine.sync(self.col)
        self.assertEqual(report2.created, 0)
        self.assertEqual(report2.updated, 0)
        self.assertEqual(report2.deleted, 0)
        self.assertEqual(len(self.col._notes), 8)  # 0 重复建卡
        self.assertEqual(self.col.update_note_calls, updates_before)  # 0 无意义写库
        self.assertIn("我的考前复习", note101.tags)  # 自定义标签保留

        # 媒体命中本地缓存：0 次新增图片 HTTP 下载！
        self.assertEqual(report2.media_downloaded, 0)
        self.assertGreaterEqual(report2.media_cached, 3)
        self.assertEqual(self.server_state.image_hits, hits_before_resync)

        # 验证生词本增量游标已持久化且第二次同步带上了 updated_since
        saved_state = SyncState.load(self.state_path)
        self.assertEqual(saved_state.vocab_updated_since, "2026-02-01T10:00:00.000Z")
        vocab_reqs = [r for r in self.server_state.requests if r["path"] == "/api/open/v1/practice/vocab"]
        self.assertEqual(len(vocab_reqs), 2)
        self.assertNotIn("updated_since", vocab_reqs[0]["query"])
        self.assertEqual(vocab_reqs[1]["query"].get("updated_since"), ["2026-02-01T10:00:00.000Z"])
        self.assertEqual(vocab_reqs[1]["query"].get("include_deleted"), ["1"])

    def test_vocab_incremental_delta_tombstones_and_resurrection(self) -> None:
        engine = self._make_engine(
            sync_wrong=False,
            sync_favorites=False,
            sync_topic_lists=False,
            sync_knowledge=False,
            sync_vocab=True,
            vocab_delete_mode="suspend",
        )
        r1 = engine.sync(self.col)
        self.assertEqual(r1.created, 2)

        # 云端变更：
        # 1) 新增生词 ubiquitous
        # 2) 更新 derivative 释义
        # 3) 软删除 ephemeral（带 deleted_at 墓碑）
        self.server_state.vocab["ubiquitous"] = {
            "headword": "ubiquitous",
            "word": "ubiquitous",
            "phonetic_uk": "/juːˈbɪkwɪtəs/",
            "phonetic_us": "/juːˈbɪkwɪtəs/",
            "pos": "adj.",
            "meaning_zh": "无处不在的",
            "collocations": ["ubiquitous computing"],
            "level_tags": ["GRE"],
            "context_sentence": "Smartphones have become ubiquitous.",
            "ai_note": "",
            "mastered": False,
            "created_at": "2026-02-02T08:00:00.000Z",
            "updated_at": "2026-02-02T08:00:00.000Z",
            "deleted_at": None,
        }
        self.server_state.vocab["derivative"]["meaning_zh"] = "导数；衍生品（已更新）"
        self.server_state.vocab["derivative"]["updated_at"] = "2026-02-02T08:05:00.000Z"
        self.server_state.vocab["ephemeral"]["deleted_at"] = "2026-02-02T08:10:00.000Z"
        self.server_state.vocab["ephemeral"]["updated_at"] = "2026-02-02T08:10:00.000Z"
        self.server_state.vocab_server_time = "2026-02-02T09:00:00.000Z"

        r2 = engine.sync(self.col)
        self.assertEqual(r2.created, 1)  # ubiquitous
        self.assertEqual(r2.updated, 1)  # derivative
        self.assertEqual(r2.deleted, 1)  # ephemeral suspended + tagged
        self.assertEqual(r2.vocab_cursor_after, "2026-02-02T09:00:00.000Z")

        eph_note = self.col.note_by_uid("vocab:ephemeral")
        assert eph_note is not None
        self.assertIn("inkmate::deleted", eph_note.tags)
        self.assertEqual(eph_note.cards()[0].queue, -1)  # 已暂停

        deriv_note = self.col.note_by_uid("vocab:derivative")
        assert deriv_note is not None
        self.assertEqual(deriv_note["MeaningZh"], "导数；衍生品（已更新）")

        # 若云端日后重新收藏 ephemeral（deleted_at 变回 None），应自动复活并取消暂停！
        self.server_state.vocab["ephemeral"]["deleted_at"] = None
        self.server_state.vocab["ephemeral"]["updated_at"] = "2026-02-03T08:00:00.000Z"
        self.server_state.vocab_server_time = "2026-02-03T09:00:00.000Z"
        r3 = engine.sync(self.col)
        self.assertEqual(r3.updated, 1)
        self.assertNotIn("inkmate::deleted", eph_note.tags)
        self.assertEqual(eph_note.cards()[0].queue, 0)  # 已取消暂停

        # 验证 tag_only 模式：仅打标签，不暂停卡片
        engine_tag_only = self._make_engine(
            sync_wrong=False,
            sync_favorites=False,
            sync_topic_lists=False,
            sync_knowledge=False,
            sync_vocab=True,
            vocab_delete_mode="tag_only",
        )
        self.server_state.vocab["ephemeral"]["deleted_at"] = "2026-02-04T08:00:00.000Z"
        self.server_state.vocab["ephemeral"]["updated_at"] = "2026-02-04T08:00:00.000Z"
        self.server_state.vocab_server_time = "2026-02-04T09:00:00.000Z"
        r4 = engine_tag_only.sync(self.col)
        self.assertEqual(r4.deleted, 1)
        self.assertIn("inkmate::deleted", eph_note.tags)
        self.assertEqual(eph_note.cards()[0].queue, 0)  # 未暂停

        # 验证 delete 模式：直接删除本地笔记
        engine_delete = self._make_engine(
            sync_wrong=False,
            sync_favorites=False,
            sync_topic_lists=False,
            sync_knowledge=False,
            sync_vocab=True,
            vocab_delete_mode="delete",
        )
        self.server_state.vocab["ubiquitous"]["deleted_at"] = "2026-02-05T08:00:00.000Z"
        self.server_state.vocab["ubiquitous"]["updated_at"] = "2026-02-05T08:00:00.000Z"
        self.server_state.vocab_server_time = "2026-02-05T09:00:00.000Z"
        r5 = engine_delete.sync(self.col)
        self.assertEqual(r5.deleted, 1)
        self.assertIsNone(self.col.note_by_uid("vocab:ubiquitous"))

    def test_vocab_mastery_write_back(self) -> None:
        engine = self._make_engine(
            sync_wrong=False,
            sync_favorites=False,
            sync_topic_lists=False,
            sync_knowledge=False,
            sync_vocab=True,
            sync_mastered_back=True,
            mastered_interval_days=21,
        )
        engine.sync(self.col)
        self.assertEqual(len(self.server_state.vocab_puts), 0)

        # 模拟在 Anki 中将 derivative 复习到间隔 25 天（>= 21），ephemeral 仍为 7 天（< 21）
        deriv_note = self.col.note_by_uid("vocab:derivative")
        eph_note = self.col.note_by_uid("vocab:ephemeral")
        assert deriv_note is not None and eph_note is not None
        deriv_note.cards()[0].ivl = 25
        eph_note.cards()[0].ivl = 7

        report = engine.sync(self.col)
        self.assertEqual(report.mastered_written_back, 1)
        self.assertEqual(len(self.server_state.vocab_puts), 1)
        put_payload = self.server_state.vocab_puts[0]
        self.assertEqual(put_payload["headword"], "derivative")
        self.assertTrue(put_payload["mastered"])
        self.assertEqual(put_payload["meaning_zh"], "导数；派生物；衍生的")
        self.assertTrue(self.server_state.vocab["derivative"]["mastered"])
        self.assertIn("inkmate::mastered", deriv_note.tags)
        self.assertEqual(deriv_note["Mastered"], "1")

        # 再次同步不应重复 PUT
        report_again = engine.sync(self.col)
        self.assertEqual(report_again.mastered_written_back, 0)
        self.assertEqual(len(self.server_state.vocab_puts), 1)

    def test_error_handling_and_chinese_messages(self) -> None:
        bad_client = InkmateClient(base_url=self.base_url, token="tku_invalid", max_retries=0)
        with self.assertRaises(InkmateApiError) as ctx:
            bad_client.get_me()
        self.assertEqual(ctx.exception.status, 401)
        self.assertEqual(ctx.exception.code, "invalid_token")
        self.assertIn("令牌", ctx.exception.message)

        ro_client = InkmateClient(
            base_url=self.base_url,
            token=self.server_state.insufficient_scope_token,
            max_retries=0,
        )
        with self.assertRaises(InkmateApiError) as ctx2:
            ro_client.upsert_vocab({"headword": "test", "meaning_zh": "测试", "mastered": True})
        self.assertEqual(ctx2.exception.status, 403)
        self.assertEqual(ctx2.exception.code, "insufficient_scope")
        self.assertIn("practice:write", ctx2.exception.message)

    def test_qt_free_package_import_and_ankiaddon_packaging(self) -> None:
        # 模拟 Anki 以包模式加载插件（无 aqt 环境下不应报错）
        spec = importlib.util.spec_from_file_location(
            "inkmate_anki_pkg_test",
            ADDON_DIR / "__init__.py",
            submodule_search_locations=[str(ADDON_DIR)],
        )
        assert spec is not None and spec.loader is not None
        pkg = importlib.util.module_from_spec(spec)
        sys.modules["inkmate_anki_pkg_test"] = pkg
        try:
            spec.loader.exec_module(pkg)
            self.assertFalse(pkg.HAS_AQT)
            self.assertTrue(hasattr(pkg, "SyncEngine"))
            self.assertTrue(hasattr(pkg, "InkmateClient"))
        finally:
            for mod_name in [k for k in sys.modules if k.startswith("inkmate_anki_pkg_test")]:
                sys.modules.pop(mod_name, None)

        # 验证 scripts/package.py 生成合规的 .ankiaddon ZIP
        pkg_spec = importlib.util.spec_from_file_location("inkmate_pkg_script", ADDON_DIR / "scripts" / "package.py")
        assert pkg_spec is not None and pkg_spec.loader is not None
        pkg_mod = importlib.util.module_from_spec(pkg_spec)
        pkg_spec.loader.exec_module(pkg_mod)

        out_zip = self.root / "test.ankiaddon"
        built = pkg_mod.build_ankiaddon(ADDON_DIR, out_zip)
        self.assertTrue(built.is_file())

        with zipfile.ZipFile(built, "r") as zf:
            names = set(zf.namelist())
            for expected in (
                "manifest.json",
                "config.json",
                "config.md",
                "__init__.py",
                "client.py",
                "converter.py",
                "media.py",
                "templates.py",
                "sync_engine.py",
                "ui.py",
            ):
                self.assertIn(expected, names)
            self.assertFalse(any(n.startswith(("tests/", "scripts/", "dist/")) for n in names))
            self.assertFalse(any("__pycache__" in n for n in names))

    def test_stdlib_only_imports_audit(self) -> None:
        """确保全部插件源码仅依赖 Python 3.10+ 标准库与可选 aqt，无任何第三方 pip 依赖。"""
        stdlib = sys.stdlib_module_names
        local_mods = {"client", "converter", "media", "templates", "sync_engine", "ui"}
        optional_anki = {"aqt"}

        for py_file in sorted(ADDON_DIR.glob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".")[0]
                        self.assertIn(
                            top,
                            stdlib | local_mods | optional_anki,
                            f"{py_file.name} 引入了非标准库模块：{top}",
                        )
                elif isinstance(node, ast.ImportFrom):
                    if node.level > 0 or not node.module:
                        continue
                    top = node.module.split(".")[0]
                    self.assertIn(
                        top,
                        stdlib | local_mods | optional_anki,
                        f"{py_file.name} 引入了非标准库模块：{top}",
                    )

    def test_cross_origin_image_never_leaks_bearer_token(self) -> None:
        """下载第三方域名图片时严禁附带同砚 Bearer 令牌。"""
        other_state = MockInkmateState()
        other_headers: list[str | None] = []

        class ExternalImageHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                other_headers.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(PNG_BYTES_B)))
                self.end_headers()
                self.wfile.write(PNG_BYTES_B)

        ext_srv = ThreadingHTTPServer(("127.0.0.1", 0), ExternalImageHandler)
        ext_port = ext_srv.server_address[1]
        ext_thread = threading.Thread(target=ext_srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        ext_thread.start()
        try:
            # 端口不同即异源，验证不携带 Authorization
            client = InkmateClient(base_url=self.base_url, token=other_state.valid_token)
            data, ctype = client.download_image(f"http://127.0.0.1:{ext_port}/ext.png")
            self.assertEqual(data, PNG_BYTES_B)
            self.assertEqual(ctype, "image/png")
            self.assertEqual(other_headers, [None])
        finally:
            ext_srv.shutdown()
            ext_srv.server_close()

    def test_qt5_legacy_collection_camel_case_compat(self) -> None:
        """验证 Qt5 旧版 Anki camelCase Collection API 兼容性。"""

        class LegacyModels:
            def __init__(self, inner: MockModelsManager) -> None:
                self._inner = inner
                self._current: dict[str, Any] | None = None

            def byName(self, name: str) -> dict[str, Any] | None:
                return self._inner.by_name(name)

            def new(self, name: str) -> dict[str, Any]:
                return self._inner.new(name)

            def newField(self, name: str) -> dict[str, Any]:
                return self._inner.new_field(name)

            def addField(self, model: dict[str, Any], fld: dict[str, Any]) -> None:
                self._inner.add_field(model, fld)

            def newTemplate(self, name: str) -> dict[str, Any]:
                return self._inner.new_template(name)

            def addTemplate(self, model: dict[str, Any], tmpl: dict[str, Any]) -> None:
                self._inner.add_template(model, tmpl)

            def add(self, model: dict[str, Any]) -> None:
                self._inner.add(model)

            def save(self, model: dict[str, Any]) -> None:
                self._inner.save(model)

            def setCurrent(self, model: dict[str, Any]) -> None:
                self._current = model

        class LegacyNote(MockNote):
            def flush(self) -> None:
                assert self._col is not None
                self._col.update_note(self)

        class LegacySched:
            def __init__(self, inner: MockSched) -> None:
                self._inner = inner

            def suspendCards(self, cids: list[int]) -> None:
                self._inner.suspend_cards(cids)

            def unsuspendCards(self, cids: list[int]) -> None:
                self._inner.unsuspend_cards(cids)

        class LegacyCol:
            def __init__(self, media_dir: Path) -> None:
                self._inner = MockAnkiCollection(media_dir)
                self.models = LegacyModels(self._inner.models)
                self.decks = self._inner.decks
                self.media = self._inner.media
                self.sched = LegacySched(self._inner.sched)

            def findNotes(self, query: str) -> list[int]:
                return self._inner.find_notes(query)

            def getNote(self, nid: int) -> MockNote:
                return self._inner.get_note(nid)

            def newNote(self, forDeck: bool = False) -> LegacyNote:
                assert self.models._current is not None
                return LegacyNote(self.models._current)

            def addNote(self, note: LegacyNote) -> None:
                did = int(note.model().get("did", 1))
                self._inner.add_note(note, did)

            def remNotes(self, nids: list[int]) -> None:
                self._inner.remove_notes(nids)

        legacy_media = self.root / "legacy.media"
        legacy_col = LegacyCol(legacy_media)
        engine = SyncEngine(
            SyncConfig.from_dict(
                {
                    "base_url": self.base_url,
                    "token": self.server_state.valid_token,
                    "sync_wrong": False,
                    "sync_favorites": False,
                    "sync_topic_lists": False,
                    "sync_knowledge": False,
                    "sync_vocab": True,
                }
            ),
            state_path=self.root / "legacy_state.json",
            media_cache_path=self.root / "legacy_media_cache.json",
        )
        rep = engine.sync(legacy_col)
        self.assertEqual(rep.created, 2)
        self.assertEqual(rep.errors, [])


if __name__ == "__main__":
    unittest.main()

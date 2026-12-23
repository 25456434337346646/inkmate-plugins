"""同砚 Anki 同步插件（Inkmate Sync）入口。

在 Anki 桌面端（Qt6 23.10+/24+ 与 Qt5 2.1.50+）加载时自动注册工具菜单与设置窗口；
在无 `aqt` 的纯 Python 环境下（如单元测试或打包脚本）安全降级，可直接导入核心模块。
"""

from __future__ import annotations

__version__ = "0.1.0"

if __package__:
    from .client import InkmateApiError, InkmateClient, discover_desktop_bridge
    from .converter import (
        convert_markdown_to_anki_html,
        format_knowledge_card_fields,
        format_options_html,
        format_question_fields,
        format_vocab_fields,
    )
    from .media import MediaManager
    from .sync_engine import SyncConfig, SyncEngine, SyncReport, SyncState
    from .templates import (
        KNOWLEDGE_MODEL_NAME,
        QUESTION_MODEL_NAME,
        VOCAB_MODEL_NAME,
        ensure_note_types,
    )
    from .ui import HAS_AQT, setup_ui
else:
    from client import InkmateApiError, InkmateClient, discover_desktop_bridge
    from converter import (
        convert_markdown_to_anki_html,
        format_knowledge_card_fields,
        format_options_html,
        format_question_fields,
        format_vocab_fields,
    )
    from media import MediaManager
    from sync_engine import SyncConfig, SyncEngine, SyncReport, SyncState
    from templates import (
        KNOWLEDGE_MODEL_NAME,
        QUESTION_MODEL_NAME,
        VOCAB_MODEL_NAME,
        ensure_note_types,
    )
    from ui import HAS_AQT, setup_ui

if HAS_AQT:
    setup_ui()

__all__ = [
    "__version__",
    "HAS_AQT",
    "InkmateApiError",
    "InkmateClient",
    "discover_desktop_bridge",
    "convert_markdown_to_anki_html",
    "format_options_html",
    "format_question_fields",
    "format_knowledge_card_fields",
    "format_vocab_fields",
    "MediaManager",
    "SyncConfig",
    "SyncEngine",
    "SyncReport",
    "SyncState",
    "QUESTION_MODEL_NAME",
    "KNOWLEDGE_MODEL_NAME",
    "VOCAB_MODEL_NAME",
    "ensure_note_types",
    "setup_ui",
]

"""同砚 Anki 插件 Qt 图形界面（兼容 Qt6 23.10+/24+ 与 Qt5 2.1.50+，无 aqt 时安全降级）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

if __package__:
    from .client import InkmateApiError, InkmateClient, discover_desktop_bridge
    from .sync_engine import SyncConfig, SyncEngine, SyncReport, SyncState
else:
    from client import InkmateApiError, InkmateClient, discover_desktop_bridge
    from sync_engine import SyncConfig, SyncEngine, SyncReport, SyncState

try:
    from aqt import gui_hooks, mw
    from aqt.qt import (
        QAction,
        QCheckBox,
        QComboBox,
        QDialog,
        QDialogButtonBox,
        QFormLayout,
        QGroupBox,
        QHBoxLayout,
        QLabel,
        QLineEdit,
        QMessageBox,
        QPushButton,
        QSpinBox,
        QVBoxLayout,
    )
    from aqt.utils import showInfo, showWarning, tooltip

    try:
        from aqt.operations import QueryOp
    except ImportError:
        QueryOp = None  # type: ignore[assignment]

    try:
        from aqt.utils import qconnect
    except ImportError:

        def qconnect(signal: Any, func: Any) -> None:  # type: ignore[misc]
            signal.connect(func)

    HAS_AQT = True
except ImportError:
    HAS_AQT = False
    mw = None  # type: ignore[assignment]
    gui_hooks = None  # type: ignore[assignment]
    QueryOp = None  # type: ignore[assignment]


ADDON_ROOT = Path(__file__).resolve().parent
ADDON_PACKAGE_NAME = __package__ or ADDON_ROOT.name


def _state_file_path() -> Path:
    user_files = ADDON_ROOT / "user_files"
    user_files.mkdir(parents=True, exist_ok=True)
    return user_files / "sync_state.json"


def _media_cache_path() -> Path:
    user_files = ADDON_ROOT / "user_files"
    user_files.mkdir(parents=True, exist_ok=True)
    return user_files / "media_cache.json"


def _load_addon_config() -> SyncConfig:
    if not HAS_AQT or mw is None:
        return SyncConfig(base_url="https://tiku.inkmate.cn", token="")
    raw = mw.addonManager.getConfig(ADDON_PACKAGE_NAME) or {}
    return SyncConfig.from_dict(raw)


def _save_addon_config(cfg: SyncConfig) -> None:
    if not HAS_AQT or mw is None:
        return
    mw.addonManager.writeConfig(ADDON_PACKAGE_NAME, cfg.to_dict())


def _line_edit_password_mode() -> Any:
    if hasattr(QLineEdit, "EchoMode"):
        return QLineEdit.EchoMode.Password
    return QLineEdit.Password


def _line_edit_normal_mode() -> Any:
    if hasattr(QLineEdit, "EchoMode"):
        return QLineEdit.EchoMode.Normal
    return QLineEdit.Normal


def _dialog_accepted_code() -> Any:
    if hasattr(QDialog, "DialogCode"):
        return QDialog.DialogCode.Accepted
    return QDialog.Accepted


def _std_button(name: str) -> Any:
    if hasattr(QDialogButtonBox, "StandardButton"):
        return getattr(QDialogButtonBox.StandardButton, name)
    return getattr(QDialogButtonBox, name)


_DELETE_MODE_OPTIONS: tuple[tuple[str, str], ...] = (
    ("suspend", "暂停卡片并打标签（推荐，保留历史）"),
    ("tag_only", "仅打 inkmate::deleted 标签"),
    ("delete", "直接删除 Anki 本地笔记"),
)


if HAS_AQT:

    class InkmateSettingsDialog(QDialog):
        """同砚同步插件图形设置窗口（兼容 Qt5/Qt6）。"""

        def __init__(self, parent: Any = None) -> None:
            super().__init__(parent or mw)
            self.setWindowTitle("同砚 Anki 同步设置")
            self.setMinimumWidth(520)

            cfg = _load_addon_config()
            self._request_timeout_seconds = cfg.request_timeout_seconds
            root = QVBoxLayout(self)

            # 1. 连接设置
            conn_group = QGroupBox("连接同砚")
            conn_form = QFormLayout(conn_group)

            url_row = QHBoxLayout()
            self.base_url_edit = QLineEdit(cfg.base_url)
            self.base_url_edit.setPlaceholderText("https://tiku.inkmate.cn")
            self.detect_btn = QPushButton("检测桌面端")
            qconnect(self.detect_btn.clicked, self._on_detect_desktop)
            url_row.addWidget(self.base_url_edit, 1)
            url_row.addWidget(self.detect_btn)
            conn_form.addRow("站点地址：", url_row)

            token_row = QHBoxLayout()
            self.token_edit = QLineEdit(cfg.token)
            self.token_edit.setPlaceholderText("粘贴 tku_ 开头的个人访问令牌")
            self.token_edit.setEchoMode(_line_edit_password_mode())
            self.show_token_btn = QPushButton("显示")
            self.show_token_btn.setCheckable(True)
            qconnect(self.show_token_btn.toggled, self._on_toggle_token)
            self.test_btn = QPushButton("测试连接")
            qconnect(self.test_btn.clicked, self._on_test_connection)
            token_row.addWidget(self.token_edit, 1)
            token_row.addWidget(self.show_token_btn)
            token_row.addWidget(self.test_btn)
            conn_form.addRow("个人令牌：", token_row)

            self.deck_root_edit = QLineEdit(cfg.deck_root)
            self.deck_root_edit.setPlaceholderText("同砚")
            conn_form.addRow("根牌组名：", self.deck_root_edit)

            self.space_ids_edit = QLineEdit(", ".join(str(x) for x in cfg.space_ids))
            self.space_ids_edit.setPlaceholderText("留空同步全部可见空间，如：1, 3")
            conn_form.addRow("限定空间 ID：", self.space_ids_edit)

            self.status_label = QLabel(
                "提示：前往同砚「个人中心 → 账号安全 → 个人访问令牌」选择「Anki 同步插件」预设即可一键生成。"
            )
            self.status_label.setWordWrap(True)
            conn_form.addRow(self.status_label)
            root.addWidget(conn_group)

            # 2. 同步内容开关
            stream_group = QGroupBox("同步学习流")
            stream_layout = QVBoxLayout(stream_group)
            self.cb_wrong = QCheckBox("错题本（同砚::错题本）")
            self.cb_wrong.setChecked(cfg.sync_wrong)
            self.cb_fav = QCheckBox("我的收藏（同砚::我的收藏）")
            self.cb_fav.setChecked(cfg.sync_favorites)
            self.cb_topic = QCheckBox("专题题单（同砚::专题题单::<名称>）")
            self.cb_topic.setChecked(cfg.sync_topic_lists)
            self.cb_knowledge = QCheckBox("知识卡片（同砚::知识卡片::<空间>）")
            self.cb_knowledge.setChecked(cfg.sync_knowledge)
            self.cb_vocab = QCheckBox("云端英语生词本（同砚::英语生词本，增量同步）")
            self.cb_vocab.setChecked(cfg.sync_vocab)
            self.cb_media = QCheckBox("自动下载题内与卡片配图到本地媒体库（按内容哈希缓存）")
            self.cb_media.setChecked(cfg.download_media)
            self.cb_startup = QCheckBox("启动 Anki 打开配置后自动同步")
            self.cb_startup.setChecked(cfg.sync_on_startup)

            for cb in (
                self.cb_wrong,
                self.cb_fav,
                self.cb_topic,
                self.cb_knowledge,
                self.cb_vocab,
                self.cb_media,
                self.cb_startup,
            ):
                stream_layout.addWidget(cb)
            root.addWidget(stream_group)

            # 3. 英语生词本策略
            vocab_group = QGroupBox("英语生词本增量与回写")
            vocab_form = QFormLayout(vocab_group)

            self.delete_mode_combo = QComboBox()
            current_idx = 0
            for idx, (val, label) in enumerate(_DELETE_MODE_OPTIONS):
                self.delete_mode_combo.addItem(label, val)
                if val == cfg.vocab_delete_mode:
                    current_idx = idx
            self.delete_mode_combo.setCurrentIndex(current_idx)
            vocab_form.addRow("云端删词处理：", self.delete_mode_combo)

            master_row = QHBoxLayout()
            self.cb_mastered_back = QCheckBox("达到复习间隔自动回写云端「已掌握」")
            self.cb_mastered_back.setChecked(cfg.sync_mastered_back)
            self.interval_spin = QSpinBox()
            self.interval_spin.setRange(1, 3650)
            self.interval_spin.setValue(cfg.mastered_interval_days)
            self.interval_spin.setSuffix(" 天")
            master_row.addWidget(self.cb_mastered_back)
            master_row.addWidget(self.interval_spin)
            vocab_form.addRow("掌握回写：", master_row)

            cursor_row = QHBoxLayout()
            state = SyncState.load(_state_file_path())
            cursor_text = state.vocab_updated_since or "尚未建立（下次将全量拉取）"
            self.cursor_label = QLabel(f"当前游标：{cursor_text}")
            self.reset_cursor_btn = QPushButton("重置游标")
            qconnect(self.reset_cursor_btn.clicked, self._on_reset_cursor)
            cursor_row.addWidget(self.cursor_label, 1)
            cursor_row.addWidget(self.reset_cursor_btn)
            vocab_form.addRow("增量状态：", cursor_row)
            root.addWidget(vocab_group)

            # 4. 按钮栏
            buttons = QDialogButtonBox(_std_button("Save") | _std_button("Cancel"))
            qconnect(buttons.accepted, self.accept)
            qconnect(buttons.rejected, self.reject)
            root.addWidget(buttons)

        def _on_toggle_token(self, checked: bool) -> None:
            self.token_edit.setEchoMode(_line_edit_normal_mode() if checked else _line_edit_password_mode())
            self.show_token_btn.setText("隐藏" if checked else "显示")

        def _on_detect_desktop(self) -> None:
            bridge = discover_desktop_bridge()
            if not bridge:
                showWarning("未检测到正在运行的同砚桌面端（local-bridge.json）。请先启动同砚桌面端或手动填入站点地址。")
                return
            self.base_url_edit.setText(str(bridge["api_base"]).rstrip("/"))
            self.token_edit.setText(str(bridge["token"]))
            self.status_label.setText(f"已自动填入同砚桌面端地址：{bridge['api_base']}")

        def _on_test_connection(self) -> None:
            base_url = self.base_url_edit.text().strip()
            token = self.token_edit.text().strip()
            if not base_url or not token:
                showWarning("请先填写站点地址与个人访问令牌。")
                return
            try:
                client = InkmateClient(base_url=base_url, token=token, timeout=15.0)
                me = client.get_me()
                name = me.get("display_name") or f"用户 #{me.get('id', '')}"
                self.status_label.setText(f"连接成功！当前同砚账号：{name}")
                showInfo(f"连接同砚成功！\n当前账号：{name}")
            except InkmateApiError as exc:
                self.status_label.setText(f"连接失败：{exc.message}")
                showWarning(f"连接失败：{exc.message}")
            except Exception as exc:
                self.status_label.setText(f"连接失败：{exc}")
                showWarning(f"连接失败：{exc}")

        def _on_reset_cursor(self) -> None:
            state_path = _state_file_path()
            state = SyncState.load(state_path)
            state.vocab_updated_since = None
            state.save(state_path)
            self.cursor_label.setText("当前游标：已重置（下次将全量拉取）")

        def to_sync_config(self) -> SyncConfig:
            raw_spaces: list[int] = []
            for part in self.space_ids_edit.text().replace("，", ",").split(","):
                part = part.strip()
                if not part:
                    continue
                try:
                    val = int(part)
                    if val > 0:
                        raw_spaces.append(val)
                except ValueError:
                    continue

            return SyncConfig.from_dict(
                {
                    "base_url": self.base_url_edit.text().strip(),
                    "token": self.token_edit.text().strip(),
                    "deck_root": self.deck_root_edit.text().strip() or "同砚",
                    "sync_wrong": self.cb_wrong.isChecked(),
                    "sync_favorites": self.cb_fav.isChecked(),
                    "sync_topic_lists": self.cb_topic.isChecked(),
                    "sync_knowledge": self.cb_knowledge.isChecked(),
                    "sync_vocab": self.cb_vocab.isChecked(),
                    "vocab_delete_mode": self.delete_mode_combo.currentData() or "suspend",
                    "sync_mastered_back": self.cb_mastered_back.isChecked(),
                    "mastered_interval_days": self.interval_spin.value(),
                    "download_media": self.cb_media.isChecked(),
                    "request_timeout_seconds": self._request_timeout_seconds,
                    "sync_on_startup": self.cb_startup.isChecked(),
                    "space_ids": raw_spaces,
                }
            )


def open_settings_dialog() -> bool:
    """打开同砚同步设置对话框，保存后返回 True。"""
    if not HAS_AQT or mw is None:
        return False
    dlg = InkmateSettingsDialog(mw)
    if dlg.exec() == _dialog_accepted_code():
        _save_addon_config(dlg.to_sync_config())
        tooltip("同砚同步设置已保存")
        return True
    return False


def trigger_sync(*, silent_if_unconfigured: bool = False) -> None:
    """在后台执行同砚同步并展示进度与同步报告。"""
    if not HAS_AQT or mw is None or mw.col is None:
        return

    cfg = _load_addon_config()
    if not cfg.token:
        if silent_if_unconfigured:
            return
        reply = QMessageBox.question(
            mw,
            "同砚 Anki 同步",
            "尚未配置同砚个人访问令牌（tku_），是否现在打开设置窗口？",
        )
        yes_val = QMessageBox.StandardButton.Yes if hasattr(QMessageBox, "StandardButton") else QMessageBox.Yes
        if reply == yes_val and open_settings_dialog():
            cfg = _load_addon_config()
        if not cfg.token:
            return

    engine = SyncEngine(
        cfg,
        state_path=_state_file_path(),
        media_cache_path=_media_cache_path(),
    )

    def _on_progress(label: str) -> None:
        if mw is not None and hasattr(mw, "taskman"):
            mw.taskman.run_on_main(lambda text=label: mw.progress.update(label=text))

    def _on_success(report: SyncReport) -> None:
        if mw is not None:
            mw.reset()
        showInfo(report.to_summary_text(), title="同砚 Anki 同步报告")

    def _on_failure(exc: Exception) -> None:
        msg = exc.message if isinstance(exc, InkmateApiError) else str(exc)
        showWarning(f"同砚同步失败：\n{msg}", title="同砚 Anki 同步失败")

    if QueryOp is not None:
        op = QueryOp(
            parent=mw,
            op=lambda col: engine.sync(col, progress_cb=_on_progress),
            success=_on_success,
        )
        if hasattr(op, "with_progress"):
            op = op.with_progress("正在同步同砚题库与生词本…")
        if hasattr(op, "failure"):
            op = op.failure(_on_failure)
        op.run_in_background()
    else:
        mw.progress.start(label="正在同步同砚题库与生词本…", immediate=True)
        try:
            report = engine.sync(mw.col)
        except Exception as exc:
            mw.progress.finish()
            _on_failure(exc)
            return
        mw.progress.finish()
        _on_success(report)


def setup_ui() -> None:
    """注册 Anki 工具菜单项、插件配置入口与可选启动自动同步钩子。"""
    if not HAS_AQT or mw is None:
        return

    sync_action = QAction("同步同砚题库与生词本", mw)
    qconnect(sync_action.triggered, lambda _checked=False: trigger_sync())
    mw.form.menuTools.addAction(sync_action)

    settings_action = QAction("同砚同步设置…", mw)
    qconnect(settings_action.triggered, lambda _checked=False: open_settings_dialog())
    mw.form.menuTools.addAction(settings_action)

    mw.addonManager.setConfigAction(ADDON_PACKAGE_NAME, open_settings_dialog)

    if gui_hooks is not None and hasattr(gui_hooks, "profile_did_open"):

        def _on_profile_open() -> None:
            cfg = _load_addon_config()
            if cfg.sync_on_startup and cfg.token:
                trigger_sync(silent_if_unconfigured=True)

        gui_hooks.profile_did_open.append(_on_profile_open)

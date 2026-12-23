#!/usr/bin/env python3
"""将同砚 Anki 同步插件打包为可直接上传 AnkiWeb 或双击安装的 `.ankiaddon` 压缩包。"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

ADDON_DIR = Path(__file__).resolve().parent.parent
DEFAULT_OUTPUT = ADDON_DIR / "dist" / "inkmate-anki-addon.ankiaddon"

# AnkiWeb 标准根级打包文件白名单（排除 tests/、scripts/、dist/、__pycache__ 与运行态文件）
PACKAGE_FILES: tuple[str, ...] = (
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
    "README.md",
)

REQUIRED_CONFIG_KEYS: tuple[str, ...] = (
    "base_url",
    "token",
    "deck_root",
    "sync_wrong",
    "sync_favorites",
    "sync_topic_lists",
    "sync_knowledge",
    "sync_vocab",
    "vocab_delete_mode",
    "sync_mastered_back",
    "mastered_interval_days",
)


def validate_metadata(addon_dir: Path) -> tuple[dict, dict]:
    manifest_path = addon_dir / "manifest.json"
    config_path = addon_dir / "config.json"

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for key in ("package", "name", "version"):
        if not manifest.get(key):
            raise ValueError(f"manifest.json 缺少必填字段：{key}")

    config = json.loads(config_path.read_text(encoding="utf-8"))
    missing_keys = [k for k in REQUIRED_CONFIG_KEYS if k not in config]
    if missing_keys:
        raise ValueError(f"config.json 缺少配置项：{', '.join(missing_keys)}")

    return manifest, config


def build_ankiaddon(addon_dir: Path = ADDON_DIR, output_path: Path = DEFAULT_OUTPUT) -> Path:
    """校验元数据并构建确定性的 `.ankiaddon` 压缩包。"""
    validate_metadata(addon_dir)

    missing_files = [rel for rel in PACKAGE_FILES if not (addon_dir / rel).is_file()]
    if missing_files:
        raise FileNotFoundError(f"缺少待打包文件：{', '.join(missing_files)}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output_path, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for rel in PACKAGE_FILES:
            src = addon_dir / rel
            info = zipfile.ZipInfo(filename=rel, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, src.read_bytes())

    # 校验压缩包完整性
    with zipfile.ZipFile(output_path, mode="r") as zf:
        bad = zf.testzip()
        if bad is not None:
            raise RuntimeError(f"生成的 .ankiaddon 校验失败，损坏文件：{bad}")

    return output_path


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    out = Path(args[0]).resolve() if args else DEFAULT_OUTPUT
    manifest, _ = validate_metadata(ADDON_DIR)
    built = build_ankiaddon(ADDON_DIR, out)
    size_kb = built.stat().st_size / 1024.0
    print(f"已成功打包：{manifest['name']} v{manifest['version']}")
    print(f"输出文件：{built} ({size_kb:.1f} KB, {len(PACKAGE_FILES)} files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

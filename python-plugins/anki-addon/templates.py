"""同砚纸面质感 Anki 笔记模板（3 套 Note Type，支持浅色/夜间模式与移动端适配）。

1. Inkmate Question（同砚题目）
2. Inkmate Knowledge Card（同砚知识卡片）
3. Inkmate Vocab（同砚英语生词）
"""

from __future__ import annotations

from typing import Any

QUESTION_MODEL_NAME = "Inkmate Question"
KNOWLEDGE_MODEL_NAME = "Inkmate Knowledge Card"
VOCAB_MODEL_NAME = "Inkmate Vocab"

QUESTION_FIELDS: tuple[str, ...] = (
    "InkmateUID",
    "Title",
    "Meta",
    "Stem",
    "Answer",
    "Analysis",
    "UserNote",
    "DeepLink",
    "UpdatedAt",
)

KNOWLEDGE_FIELDS: tuple[str, ...] = (
    "InkmateUID",
    "Title",
    "KindBadge",
    "Summary",
    "Body",
    "Relations",
    "DeepLink",
    "Revision",
)

VOCAB_FIELDS: tuple[str, ...] = (
    "InkmateUID",
    "Word",
    "Headword",
    "PhoneticUK",
    "PhoneticUS",
    "POS",
    "MeaningZh",
    "Collocations",
    "ContextSentence",
    "AINote",
    "LevelTags",
    "Mastered",
    "DeepLink",
    "UpdatedAt",
)

SHARED_PAPER_CSS = """
.card {
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB",
               "Noto Serif SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  font-size: 16px;
  line-height: 1.72;
  color: #24211e;
  background-color: #f3efe7;
  margin: 0;
  padding: 16px 12px 28px;
  text-align: left;
  -webkit-font-smoothing: antialiased;
}

.ink-sheet {
  max-width: 720px;
  margin: 0 auto;
  background: #faf8f4;
  border: 1px solid #e3dccf;
  border-radius: 12px;
  padding: 20px 22px;
  box-shadow: 0 2px 10px rgba(36, 33, 30, 0.05);
}

.ink-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 14px;
  padding-bottom: 10px;
  border-bottom: 1px solid #eae3d7;
}

.ink-brand {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: #8c3b2b;
  margin-right: 4px;
}

.ink-badge {
  display: inline-block;
  font-size: 12px;
  line-height: 1.3;
  padding: 2px 8px;
  border-radius: 999px;
  background: #efeae0;
  color: #554d44;
  border: 1px solid #e1d9cb;
}

.ink-badge-type {
  background: #f5e6e2;
  color: #8c3b2b;
  border-color: #e6c6be;
  font-weight: 600;
}

.ink-badge-source {
  background: #e9eff0;
  color: #2c4a52;
  border-color: #cfe0e3;
}

.ink-badge-diff {
  color: #a66a1f;
  background: #f9f1df;
  border-color: #ebd7ad;
}

.ink-badge-kp,
.ink-badge-level {
  background: #edf2ec;
  color: #2f5738;
  border-color: #cfe0d2;
}

.ink-q-title,
.ink-card-title {
  font-size: 19px;
  font-weight: 700;
  color: #1f1c18;
  margin: 0 0 10px;
  line-height: 1.45;
}

.ink-p {
  margin: 0 0 10px;
}

.ink-p:last-child {
  margin-bottom: 0;
}

.ink-h {
  margin: 12px 0 6px;
  font-weight: 700;
  color: #2c4a52;
}

.ink-math-block {
  margin: 10px 0;
  overflow-x: auto;
  text-align: center;
}

/* 同砚跨学科富文本原语 */
.ink-wave {
  text-decoration: underline wavy #b84a39;
  text-underline-offset: 4px;
  text-decoration-thickness: 1.5px;
}

.ink-dot {
  text-emphasis: dot;
  -webkit-text-emphasis: dot;
  text-emphasis-position: under;
  -webkit-text-emphasis-position: under;
}

.ink-uline {
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-thickness: 1.4px;
}

.ink-blank {
  display: inline-block;
  border-bottom: 1.5px solid #443e37;
  margin: 0 3px;
  text-align: center;
  line-height: 1.2;
}

.ink-blank-num {
  min-width: 2.8ch;
  font-size: 13px;
  color: #6d645b;
  font-weight: 600;
}

.ink-img {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
  margin: 8px 0;
  border: 1px solid #e7e0d4;
}

.ink-align-center { text-align: center; }
.ink-align-right { text-align: right; }
.ink-align-left { text-align: left; }

.ink-options {
  list-style: none;
  margin: 12px 0 4px;
  padding: 0;
  display: grid;
  gap: 8px;
}

.ink-option {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 10px;
  background: #f4efe6;
  border: 1px solid #e6dfd2;
  border-radius: 8px;
}

.ink-opt-label {
  font-weight: 700;
  color: #8c3b2b;
  flex: 0 0 auto;
}

.ink-opt-body {
  flex: 1 1 auto;
}

.ink-subq-list {
  margin-top: 14px;
  display: grid;
  gap: 12px;
}

.ink-subq {
  padding: 10px 12px;
  border-left: 3px solid #cbbda8;
  background: #f6f2ea;
  border-radius: 0 8px 8px 0;
}

.ink-subq-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.ink-subq-num {
  font-weight: 700;
  color: #2c4a52;
}

.ink-sub-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: #e6dfd2;
  color: #554d44;
}

.ink-divider {
  border: none;
  border-top: 1px dashed #d6ccbc;
  margin: 18px 0;
}

.ink-section {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 9px;
  background: #f5f1e9;
  border: 1px solid #e5ddd0;
}

.ink-section-answer {
  background: #eef4ef;
  border-color: #cfe0d2;
}

.ink-section-note {
  background: #fdf6e9;
  border-color: #ead6b0;
}

.ink-section-title {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: #6b6156;
  margin-bottom: 6px;
  text-transform: uppercase;
}

.ink-section-answer .ink-section-title {
  color: #2c5b37;
}

.ink-section-note .ink-section-title {
  color: #935f1a;
}

.ink-extra-block,
.ink-seg {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed #dfd6c7;
}

.ink-extra-title,
.ink-seg-title {
  font-size: 13px;
  font-weight: 700;
  color: #2c4a52;
  margin-bottom: 4px;
}

.ink-quote {
  margin: 8px 0;
  padding: 8px 12px;
  border-left: 3px solid #8c3b2b;
  background: #f4eee4;
  color: #463f38;
  border-radius: 0 6px 6px 0;
}

.ink-table {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: 14px;
}

.ink-table th,
.ink-table td {
  border: 1px solid #d9d0c1;
  padding: 6px 8px;
  text-align: left;
}

.ink-table th {
  background: #eee7da;
  font-weight: 600;
}

.ink-list {
  margin: 6px 0 8px;
  padding-left: 22px;
}

.ink-code {
  background: #23211e;
  color: #f4efe6;
  padding: 10px 12px;
  border-radius: 8px;
  overflow-x: auto;
  font-size: 13px;
  line-height: 1.5;
}

.ink-inline-code {
  background: #ece5d8;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 0.92em;
}

.ink-lab-badge {
  display: inline-block;
  margin: 6px 0;
  padding: 4px 10px;
  border-radius: 6px;
  background: #e9eff0;
  color: #2c4a52;
  font-size: 13px;
  font-weight: 600;
}

.ink-wikilink {
  color: #2c4a52;
  border-bottom: 1px dashed #2c4a52;
}

.ink-rel-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.ink-rel-label {
  font-size: 12px;
  font-weight: 600;
  color: #6b6156;
}

.ink-rel-chip {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 6px;
  background: #ece6db;
  color: #3a342e;
}

/* 英语生词本专属排版 */
.ink-vocab-word {
  font-family: Georgia, "Times New Roman", "Noto Serif", serif;
  font-size: 32px;
  font-weight: 700;
  color: #1f1c18;
  letter-spacing: 0.01em;
  margin: 4px 0 8px;
}

.ink-phonetics {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 14px;
  color: #5e554c;
  margin-bottom: 10px;
}

.ink-phon-tag {
  display: inline-block;
  font-size: 11px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
  background: #ebe4d7;
  color: #6b6156;
  margin-right: 4px;
}

.ink-pos {
  display: inline-block;
  font-style: italic;
  font-weight: 700;
  color: #8c3b2b;
  margin-right: 8px;
}

.ink-meaning {
  font-size: 18px;
  font-weight: 600;
  color: #1f1c18;
}

.ink-colloc-list {
  margin: 4px 0 0;
  padding-left: 18px;
  color: #38332d;
}

.ink-context {
  font-family: Georgia, "Times New Roman", serif;
  font-size: 15px;
  color: #3d3730;
  line-height: 1.65;
}

.ink-word-hl {
  background: #f6e2b3;
  color: inherit;
  padding: 0 3px;
  border-radius: 3px;
}

.ink-footer {
  margin-top: 18px;
  padding-top: 12px;
  border-top: 1px solid #eae3d7;
  display: flex;
  justify-content: flex-end;
}

.ink-deeplink {
  display: inline-block;
  font-size: 13px;
  font-weight: 600;
  color: #2c4a52;
  text-decoration: none;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid #cfe0e3;
  background: #eef4f5;
}

.ink-deeplink:hover {
  background: #e1ecef;
}

/* 夜间模式（兼容 Anki Desktop .nightMode 与 AnkiDroid .night_mode） */
.nightMode .card,
.night_mode .card,
.card.nightMode,
.card.night_mode {
  background-color: #14161a;
  color: #e6e1d9;
}

.nightMode .ink-sheet,
.night_mode .ink-sheet {
  background: #1c1f24;
  border-color: #2f343d;
  box-shadow: none;
}

.nightMode .ink-header,
.night_mode .ink-header,
.nightMode .ink-footer,
.night_mode .ink-footer {
  border-color: #2d323b;
}

.nightMode .ink-brand,
.night_mode .ink-brand,
.nightMode .ink-opt-label,
.night_mode .ink-opt-label,
.nightMode .ink-pos,
.night_mode .ink-pos {
  color: #e08775;
}

.nightMode .ink-q-title,
.night_mode .ink-q-title,
.nightMode .ink-card-title,
.night_mode .ink-card-title,
.nightMode .ink-vocab-word,
.night_mode .ink-vocab-word,
.nightMode .ink-meaning,
.night_mode .ink-meaning {
  color: #f5f1ea;
}

.nightMode .ink-badge,
.night_mode .ink-badge,
.nightMode .ink-rel-chip,
.night_mode .ink-rel-chip,
.nightMode .ink-phon-tag,
.night_mode .ink-phon-tag {
  background: #272b33;
  border-color: #393f4a;
  color: #c8c2b8;
}

.nightMode .ink-badge-type,
.night_mode .ink-badge-type {
  background: #3a2420;
  border-color: #5b3630;
  color: #f0a495;
}

.nightMode .ink-badge-source,
.night_mode .ink-badge-source,
.nightMode .ink-lab-badge,
.night_mode .ink-lab-badge {
  background: #203136;
  border-color: #314b53;
  color: #93c9d4;
}

.nightMode .ink-badge-kp,
.night_mode .ink-badge-kp,
.nightMode .ink-badge-level,
.night_mode .ink-badge-level {
  background: #203326;
  border-color: #304d39;
  color: #9ad1a8;
}

.nightMode .ink-option,
.night_mode .ink-option,
.nightMode .ink-section,
.night_mode .ink-section,
.nightMode .ink-subq,
.night_mode .ink-subq,
.nightMode .ink-quote,
.night_mode .ink-quote {
  background: #23272e;
  border-color: #343a44;
  color: #e2ddd4;
}

.nightMode .ink-section-answer,
.night_mode .ink-section-answer {
  background: #1c2c22;
  border-color: #2f4d39;
}

.nightMode .ink-section-answer .ink-section-title,
.night_mode .ink-section-answer .ink-section-title {
  color: #8fd1a1;
}

.nightMode .ink-section-note,
.night_mode .ink-section-note {
  background: #2d261a;
  border-color: #4f4027;
}

.nightMode .ink-section-note .ink-section-title,
.night_mode .ink-section-note .ink-section-title {
  color: #e8be78;
}

.nightMode .ink-section-title,
.night_mode .ink-section-title,
.nightMode .ink-phonetics,
.night_mode .ink-phonetics,
.nightMode .ink-rel-label,
.night_mode .ink-rel-label {
  color: #a9a297;
}

.nightMode .ink-extra-title,
.night_mode .ink-extra-title,
.nightMode .ink-seg-title,
.night_mode .ink-seg-title,
.nightMode .ink-subq-num,
.night_mode .ink-subq-num,
.nightMode .ink-h,
.night_mode .ink-h {
  color: #8ec5d1;
}

.nightMode .ink-divider,
.night_mode .ink-divider,
.nightMode .ink-extra-block,
.night_mode .ink-extra-block,
.nightMode .ink-seg,
.night_mode .ink-seg {
  border-color: #343a44;
}

.nightMode .ink-table th,
.night_mode .ink-table th {
  background: #272c34;
}

.nightMode .ink-table th,
.night_mode .ink-table th,
.nightMode .ink-table td,
.night_mode .ink-table td {
  border-color: #39404b;
}

.nightMode .ink-blank,
.night_mode .ink-blank {
  border-bottom-color: #b7afa3;
}

.nightMode .ink-inline-code,
.night_mode .ink-inline-code {
  background: #2d323b;
}

.nightMode .ink-context,
.night_mode .ink-context,
.nightMode .ink-colloc-list,
.night_mode .ink-colloc-list {
  color: #d6d0c7;
}

.nightMode .ink-word-hl,
.night_mode .ink-word-hl {
  background: #53421e;
  color: #fce8bc;
}

.nightMode .ink-deeplink,
.night_mode .ink-deeplink {
  background: #1f3136;
  border-color: #314d55;
  color: #95ccd7;
}
""".strip()


QUESTION_FRONT_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 题目</span>
    {{Meta}}
  </div>
  <div class="ink-body">{{Stem}}</div>
</div>
""".strip()

QUESTION_BACK_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 题目</span>
    {{Meta}}
  </div>
  <div class="ink-body">{{Stem}}</div>
  <hr class="ink-divider">
  {{#Answer}}
  <div class="ink-section ink-section-answer">
    <div class="ink-section-title">参考答案</div>
    <div>{{Answer}}</div>
  </div>
  {{/Answer}}
  {{#Analysis}}
  <div class="ink-section">
    <div class="ink-section-title">题目解析</div>
    <div>{{Analysis}}</div>
  </div>
  {{/Analysis}}
  {{#UserNote}}
  <div class="ink-section ink-section-note">
    <div class="ink-section-title">我的笔记</div>
    <div>{{UserNote}}</div>
  </div>
  {{/UserNote}}
  {{#DeepLink}}
  <div class="ink-footer">
    <a class="ink-deeplink" href="{{DeepLink}}">在同砚中打开原题 ↗</a>
  </div>
  {{/DeepLink}}
</div>
""".strip()

KNOWLEDGE_FRONT_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 知识卡片</span>
    {{KindBadge}}
  </div>
  <div class="ink-card-title">{{Title}}</div>
  {{#Summary}}
  <div class="ink-section">
    <div class="ink-section-title">核心提示</div>
    <div>{{Summary}}</div>
  </div>
  {{/Summary}}
</div>
""".strip()

KNOWLEDGE_BACK_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 知识卡片</span>
    {{KindBadge}}
  </div>
  <div class="ink-card-title">{{Title}}</div>
  {{#Summary}}
  <div class="ink-section">
    <div class="ink-section-title">核心摘要</div>
    <div>{{Summary}}</div>
  </div>
  {{/Summary}}
  <hr class="ink-divider">
  {{#Body}}
  <div class="ink-body">{{Body}}</div>
  {{/Body}}
  {{#Relations}}
  <div class="ink-section">
    <div class="ink-section-title">关联脉络</div>
    <div>{{Relations}}</div>
  </div>
  {{/Relations}}
  {{#DeepLink}}
  <div class="ink-footer">
    <a class="ink-deeplink" href="{{DeepLink}}">在同砚中查看卡片 ↗</a>
  </div>
  {{/DeepLink}}
</div>
""".strip()

VOCAB_FRONT_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 英语生词本</span>
    {{LevelTags}}
  </div>
  <div class="ink-vocab-word">{{Word}}</div>
  <div class="ink-phonetics">
    {{#PhoneticUK}}<span><span class="ink-phon-tag">英</span>{{PhoneticUK}}</span>{{/PhoneticUK}}
    {{#PhoneticUS}}<span><span class="ink-phon-tag">美</span>{{PhoneticUS}}</span>{{/PhoneticUS}}
  </div>
  {{#ContextSentence}}
  <div class="ink-section">
    <div class="ink-section-title">语境例句</div>
    <div class="ink-context">{{ContextSentence}}</div>
  </div>
  {{/ContextSentence}}
</div>
""".strip()

VOCAB_BACK_TMPL = """
<div class="ink-sheet">
  <div class="ink-header">
    <span class="ink-brand">同砚 · 英语生词本</span>
    {{LevelTags}}
  </div>
  <div class="ink-vocab-word">{{Word}}</div>
  <div class="ink-phonetics">
    {{#PhoneticUK}}<span><span class="ink-phon-tag">英</span>{{PhoneticUK}}</span>{{/PhoneticUK}}
    {{#PhoneticUS}}<span><span class="ink-phon-tag">美</span>{{PhoneticUS}}</span>{{/PhoneticUS}}
  </div>
  <hr class="ink-divider">
  <div class="ink-section ink-section-answer">
    <div class="ink-section-title">词义</div>
    <div>{{#POS}}<span class="ink-pos">{{POS}}</span>{{/POS}}<span class="ink-meaning">{{MeaningZh}}</span></div>
  </div>
  {{#Collocations}}
  <div class="ink-section">
    <div class="ink-section-title">常见搭配</div>
    <div>{{Collocations}}</div>
  </div>
  {{/Collocations}}
  {{#ContextSentence}}
  <div class="ink-section">
    <div class="ink-section-title">语境例句</div>
    <div class="ink-context">{{ContextSentence}}</div>
  </div>
  {{/ContextSentence}}
  {{#AINote}}
  <div class="ink-section ink-section-note">
    <div class="ink-section-title">记忆助记</div>
    <div>{{AINote}}</div>
  </div>
  {{/AINote}}
  {{#DeepLink}}
  <div class="ink-footer">
    <a class="ink-deeplink" href="{{DeepLink}}">在同砚生词本查看 ↗</a>
  </div>
  {{/DeepLink}}
</div>
""".strip()


NOTE_TYPE_SPECS: tuple[dict[str, Any], ...] = (
    {
        "name": QUESTION_MODEL_NAME,
        "fields": QUESTION_FIELDS,
        "sortf": 1,  # Title
        "template_name": "同砚题目复习",
        "qfmt": QUESTION_FRONT_TMPL,
        "afmt": QUESTION_BACK_TMPL,
        "css": SHARED_PAPER_CSS,
    },
    {
        "name": KNOWLEDGE_MODEL_NAME,
        "fields": KNOWLEDGE_FIELDS,
        "sortf": 1,  # Title
        "template_name": "同砚知识回忆",
        "qfmt": KNOWLEDGE_FRONT_TMPL,
        "afmt": KNOWLEDGE_BACK_TMPL,
        "css": SHARED_PAPER_CSS,
    },
    {
        "name": VOCAB_MODEL_NAME,
        "fields": VOCAB_FIELDS,
        "sortf": 1,  # Word
        "template_name": "同砚英语生词",
        "qfmt": VOCAB_FRONT_TMPL,
        "afmt": VOCAB_BACK_TMPL,
        "css": SHARED_PAPER_CSS,
    },
)


def _call_compat(obj: Any, snake: str, camel: str, *args: Any) -> Any:
    fn = getattr(obj, snake, None) or getattr(obj, camel)
    return fn(*args)


def ensure_note_types(col: Any) -> dict[str, Any]:
    """确保 3 套同砚 Anki Note Type 已存在且字段完整，兼容 Qt5 与 Qt6 版本 Anki。"""
    mm = col.models
    result: dict[str, Any] = {}

    for spec in NOTE_TYPE_SPECS:
        name = spec["name"]
        model = _call_compat(mm, "by_name", "byName", name)
        if model is None:
            model = mm.new(name)
            for field_name in spec["fields"]:
                fld = _call_compat(mm, "new_field", "newField", field_name)
                _call_compat(mm, "add_field", "addField", model, fld)
            tmpl = _call_compat(mm, "new_template", "newTemplate", spec["template_name"])
            tmpl["qfmt"] = spec["qfmt"]
            tmpl["afmt"] = spec["afmt"]
            _call_compat(mm, "add_template", "addTemplate", model, tmpl)
            model["css"] = spec["css"]
            model["sortf"] = spec["sortf"]
            mm.add(model)
            model = _call_compat(mm, "by_name", "byName", name) or model
        else:
            existing_fields = {f["name"] for f in model.get("flds", [])}
            modified = False
            for field_name in spec["fields"]:
                if field_name not in existing_fields:
                    fld = _call_compat(mm, "new_field", "newField", field_name)
                    _call_compat(mm, "add_field", "addField", model, fld)
                    modified = True
            if modified:
                _call_compat(mm, "save", "save", model)
        result[name] = model

    return result

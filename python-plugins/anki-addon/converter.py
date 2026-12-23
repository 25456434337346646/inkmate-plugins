"""同砚富文本 Markdown + LaTeX → Anki HTML / MathJax 转换器。

支持特性：
- 行内公式 `$...$` → `\\(...\\)`，展示公式 `$$...$$` → `\\[...\\]`（自动转义 `< > &` 避免被 HTML 解析破坏）
- 同砚跨学科富文本原语：`~~波浪线~~`、`==着重号==`、`++下划线++`、带题号挖空 `__1__`、填空横线 `____`
- 常用 Markdown 语法：标题、粗体、斜体、引用、列表、表格、行内/围栏代码块、安全链接
- 配图 `![alt](url){width=... align=...}` 自动交由媒体解析器下载并替换为本地 `<img>`
- 选择题选项（A/B/C/D）与一材多题（`sub_questions`）的正面/背面结构化渲染
"""

from __future__ import annotations

import html
import re
import urllib.parse
from typing import Any, Callable

MediaResolver = Callable[[str], str | None]

# 预编译正则
_RE_FENCED_CODE = re.compile(r"```([a-zA-Z0-9_+-]*)\n(.*?)```", re.DOTALL)
_RE_INLINE_CODE = re.compile(r"`([^`\n]+)`")
_RE_DISPLAY_DOLLAR = re.compile(r"(?<!\\)\$\$(.+?)(?<!\\)\$\$", re.DOTALL)
_RE_DISPLAY_BRACKET = re.compile(r"\\\[(.+?)\\\]", re.DOTALL)
_RE_INLINE_PAREN = re.compile(r"\\\((.+?)\\\)", re.DOTALL)
_RE_INLINE_DOLLAR = re.compile(r"(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)(?<!\\)\$")
_RE_ESCAPED_DOLLAR = re.compile(r"\\\$")
_RE_IMAGE = re.compile(r"!\[([^\]]*)\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)(?:\{([^}]*)\})?")
_RE_LAB_LINE = re.compile(r"^::(chem|physics)-lab\[([^\]]*)\]\{exp=([a-z0-9-]+)\}\s*$", re.MULTILINE)
_RE_WIKILINK = re.compile(r"\[\[([^\[\]\n]+)\]\]")

_RE_LINK = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+)\)")
_RE_BOLD = re.compile(r"\*\*(.+?)\*\*", re.DOTALL)
_RE_ITALIC = re.compile(r"(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)")
_RE_WAVE = re.compile(r"~~(.+?)~~", re.DOTALL)
_RE_DOT = re.compile(r"==(.+?)==", re.DOTALL)
_RE_ULINE = re.compile(r"\+\+(.+?)\+\+", re.DOTALL)
_RE_NUM_BLANK = re.compile(r"(?<![A-Za-z0-9_])__([1-9][0-9]?)__(?![A-Za-z0-9_])")
_RE_PLAIN_BLANK = re.compile(r"(?<![A-Za-z0-9_])(_{3,})(?![A-Za-z0-9_])")

_RE_OPTION_PREFIX = re.compile(r"^\s*(?:[\(（]?([A-H])[\)）\.\、\s]\s*)(.*)$", re.DOTALL)
_RE_HEADING = re.compile(r"^(#{1,4})\s+(.*)$")
_RE_UL_ITEM = re.compile(r"^\s*[-*•]\s+(.*)$")
_RE_OL_ITEM = re.compile(r"^\s*\d+[\.\、]\s+(.*)$")
_RE_TABLE_SEP = re.compile(r"^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$")

_LAB_LABELS = {
    "chem": "化学实验",
    "physics": "物理实验",
}

_KIND_LABELS = {
    "concept": "概念",
    "theorem": "定理",
    "formula": "公式",
    "method": "方法",
    "pitfall": "易错点",
    "example": "典例",
    "summary": "总结",
    "note": "笔记",
}

_EXTRA_BLOCK_LABELS = {
    "hint": "思路提示",
    "comment": "名师点评",
    "extension": "拓展延伸",
    "source_analysis": "考点溯源",
    "grammar": "语法要点",
    "vocabulary": "核心词汇",
    "experiment": "实验探究",
    "appreciation": "赏析",
}


def _escape_math(expr: str) -> str:
    """在交给 MathJax 前转义 HTML 特殊字符，防止 `<` / `>` / `&` 被浏览器当成标签吞掉。"""
    return html.escape(expr.strip(), quote=False)


def _render_image_tag(alt: str, src: str, attrs_raw: str | None, media_resolver: MediaResolver | None) -> str:
    resolved = media_resolver(src) if media_resolver else None
    final_src = resolved if resolved else src
    safe_src = html.escape(final_src, quote=True)
    safe_alt = html.escape(alt or "", quote=True)

    styles: list[str] = []
    wrap_class = "ink-img-wrap"
    if attrs_raw:
        width_match = re.search(r"width\s*=\s*([0-9]{1,3}%|[0-9]{1,4}px)", attrs_raw)
        if width_match:
            styles.append(f"max-width:{width_match.group(1)}")
        align_match = re.search(r"align\s*=\s*(left|center|right)", attrs_raw)
        if align_match:
            wrap_class = f"ink-img-wrap ink-align-{align_match.group(1)}"

    style_attr = f' style="{";".join(styles)}"' if styles else ""
    img_tag = f'<img class="ink-img" src="{safe_src}" alt="{safe_alt}"{style_attr}>'
    if wrap_class != "ink-img-wrap":
        return f'<div class="{wrap_class}">{img_tag}</div>'
    return img_tag


def _apply_inline_formatting(text: str) -> str:
    """对已做 HTML 转义、且数学/代码/图片已占位保护的行内文本应用富文本格式。"""
    # 链接仅放行 http/https
    text = _RE_LINK.sub(
        lambda m: f'<a class="ink-link" href="{html.escape(m.group(2), quote=True)}" target="_blank" rel="noopener">{m.group(1)}</a>',
        text,
    )
    text = _RE_BOLD.sub(r"<strong>\1</strong>", text)
    text = _RE_ITALIC.sub(r"<em>\1</em>", text)
    # 同砚富文本原语：~~波浪线~~、==着重号==、++下划线++
    text = _RE_WAVE.sub(r'<span class="ink-wave">\1</span>', text)
    text = _RE_DOT.sub(r'<span class="ink-dot">\1</span>', text)
    text = _RE_ULINE.sub(r'<span class="ink-uline">\1</span>', text)
    # 带题号挖空 __1__ 与普通填空横线 ____
    text = _RE_NUM_BLANK.sub(r'<span class="ink-blank ink-blank-num">\1</span>', text)

    def _replace_blank(match: re.Match[str]) -> str:
        width_ch = max(2, min(12, len(match.group(1))))
        return f'<span class="ink-blank" style="min-width:{width_ch}ch">&nbsp;</span>'

    text = _RE_PLAIN_BLANK.sub(_replace_blank, text)
    return text


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def _render_blocks(escaped_text: str) -> str:
    """将已保护占位符并转义的文本按块级元素（标题、引用、表格、列表、段落）渲染为 HTML。"""
    lines = escaped_text.split("\n")
    blocks: list[str] = []
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        # 独立占位块（如围栏代码块或块级公式）直接透出，不外包 <p>
        if re.fullmatch(r"\x00INKB\d+\x00", stripped):
            blocks.append(stripped)
            i += 1
            continue

        # 标题
        heading_match = _RE_HEADING.match(stripped)
        if heading_match:
            level = min(4, max(3, len(heading_match.group(1)) + 1))
            blocks.append(f'<h{level} class="ink-h">{_apply_inline_formatting(heading_match.group(2))}</h{level}>')
            i += 1
            continue

        # Markdown 表格
        if "|" in line and i + 1 < n and _RE_TABLE_SEP.match(lines[i + 1]):
            headers = _split_table_row(line)
            i += 2
            body_rows: list[list[str]] = []
            while i < n and lines[i].strip() and "|" in lines[i]:
                body_rows.append(_split_table_row(lines[i]))
                i += 1
            thead = "".join(f"<th>{_apply_inline_formatting(cell)}</th>" for cell in headers)
            tbody = "".join(
                "<tr>" + "".join(f"<td>{_apply_inline_formatting(cell)}</td>" for cell in row) + "</tr>"
                for row in body_rows
            )
            blocks.append(f'<table class="ink-table"><thead><tr>{thead}</tr></thead><tbody>{tbody}</tbody></table>')
            continue

        # 引用块（注意 HTML 转义后 `>` 变为 `&gt;`）
        if stripped.startswith("&gt;"):
            quote_lines: list[str] = []
            while i < n and lines[i].strip().startswith("&gt;"):
                content = lines[i].strip()[4:]
                if content.startswith(" "):
                    content = content[1:]
                quote_lines.append(_apply_inline_formatting(content))
                i += 1
            blocks.append(f'<blockquote class="ink-quote">{"<br>".join(quote_lines)}</blockquote>')
            continue

        # 无序列表
        if _RE_UL_ITEM.match(line):
            items: list[str] = []
            while i < n:
                m = _RE_UL_ITEM.match(lines[i])
                if not m:
                    break
                items.append(f"<li>{_apply_inline_formatting(m.group(1))}</li>")
                i += 1
            blocks.append(f'<ul class="ink-list">{"".join(items)}</ul>')
            continue

        # 有序列表
        if _RE_OL_ITEM.match(line):
            items = []
            while i < n:
                m = _RE_OL_ITEM.match(lines[i])
                if not m:
                    break
                items.append(f"<li>{_apply_inline_formatting(m.group(1))}</li>")
                i += 1
            blocks.append(f'<ol class="ink-list">{"".join(items)}</ol>')
            continue

        # 普通段落：合并到空行或下一个块级起始行
        para_lines: list[str] = []
        while i < n:
            cur = lines[i]
            cur_s = cur.strip()
            if not cur_s:
                break
            if para_lines and (
                re.fullmatch(r"\x00INKB\d+\x00", cur_s)
                or _RE_HEADING.match(cur_s)
                or cur_s.startswith("&gt;")
                or _RE_UL_ITEM.match(cur)
                or _RE_OL_ITEM.match(cur)
                or ("|" in cur and i + 1 < n and _RE_TABLE_SEP.match(lines[i + 1]))
            ):
                break
            para_lines.append(_apply_inline_formatting(cur))
            i += 1
        blocks.append(f'<p class="ink-p">{"<br>".join(para_lines)}</p>')

    return "\n".join(blocks)


def convert_markdown_to_anki_html(
    text: str | None,
    *,
    media_resolver: MediaResolver | None = None,
    inline: bool = False,
) -> str:
    """将同砚 Markdown + LaTeX 文本安全转换为 Anki HTML（含 MathJax 定界符）。"""
    if not text:
        return ""
    src = str(text).replace("\r\n", "\n").replace("\r", "\n").strip()
    if not src:
        return ""

    placeholders: dict[str, str] = {}

    def stash(html_fragment: str, *, block: bool = False) -> str:
        prefix = "INKB" if block else "INKI"
        token = f"\x00{prefix}{len(placeholders)}\x00"
        placeholders[token] = html_fragment
        return token

    # 1. 围栏代码块
    src = _RE_FENCED_CODE.sub(
        lambda m: stash(
            f'<pre class="ink-code"><code>{html.escape(m.group(2).rstrip(), quote=False)}</code></pre>',
            block=not inline,
        ),
        src,
    )

    # 2. 行内代码
    src = _RE_INLINE_CODE.sub(
        lambda m: stash(f'<code class="ink-inline-code">{html.escape(m.group(1), quote=False)}</code>'),
        src,
    )

    # 3. 展示态公式 $$...$$ 与 \[...\]
    src = _RE_DISPLAY_DOLLAR.sub(
        lambda m: stash(f'<div class="ink-math-block">\\[{_escape_math(m.group(1))}\\]</div>', block=not inline),
        src,
    )
    src = _RE_DISPLAY_BRACKET.sub(
        lambda m: stash(f'<div class="ink-math-block">\\[{_escape_math(m.group(1))}\\]</div>', block=not inline),
        src,
    )

    # 4. 行内公式 \(...\) 与 $...$
    src = _RE_INLINE_PAREN.sub(
        lambda m: stash(f"\\({_escape_math(m.group(1))}\\)"),
        src,
    )
    src = _RE_INLINE_DOLLAR.sub(
        lambda m: stash(f"\\({_escape_math(m.group(1))}\\)"),
        src,
    )

    # 5. 转义美元符 \$
    src = _RE_ESCAPED_DOLLAR.sub(lambda _: stash("$"), src)

    # 6. 配图 ![](url){attrs}
    src = _RE_IMAGE.sub(
        lambda m: stash(_render_image_tag(m.group(1), m.group(2), m.group(3), media_resolver)),
        src,
    )

    # 7. 同砚交互实验指令 ::chem-lab[...]{exp=...}
    src = _RE_LAB_LINE.sub(
        lambda m: stash(
            f'<div class="ink-lab-badge">【{_LAB_LABELS.get(m.group(1), "实验")}】{html.escape(m.group(2) or m.group(3), quote=False)}</div>',
            block=not inline,
        ),
        src,
    )

    # 8. 双链语法 [[卡片标题]]
    src = _RE_WIKILINK.sub(
        lambda m: stash(f'<span class="ink-wikilink">{html.escape(m.group(1), quote=False)}</span>'),
        src,
    )

    # 9. 转义剩余正文中的 HTML 特殊字符（防 XSS）
    escaped = html.escape(src, quote=False)

    # 10. 块级或行内渲染
    if inline:
        rendered = _apply_inline_formatting(escaped).replace("\n", "<br>")
    else:
        rendered = _render_blocks(escaped)

    # 11. 还原全部占位符
    for token, fragment in placeholders.items():
        rendered = rendered.replace(token, fragment)
    return rendered


def format_options_html(
    options: list[str] | None,
    *,
    media_resolver: MediaResolver | None = None,
) -> str:
    """将同砚题目选项列表渲染为整齐的 A/B/C/D HTML 结构。"""
    if not options:
        return ""
    items: list[str] = []
    for idx, raw_opt in enumerate(options):
        text = str(raw_opt or "").strip()
        if not text:
            continue
        default_letter = chr(ord("A") + idx) if idx < 26 else str(idx + 1)
        m = _RE_OPTION_PREFIX.match(text)
        if m:
            label = m.group(1)
            body_text = m.group(2).strip()
        else:
            label = default_letter
            body_text = text
        body_html = convert_markdown_to_anki_html(body_text, media_resolver=media_resolver, inline=True)
        items.append(
            f'<li class="ink-option">'
            f'<span class="ink-opt-label">{html.escape(label)}.</span>'
            f'<span class="ink-opt-body">{body_html}</span>'
            f"</li>"
        )
    if not items:
        return ""
    return f'<ol class="ink-options">{"".join(items)}</ol>'


def format_sub_questions_front_html(
    sub_questions: list[dict[str, Any]] | None,
    *,
    numbering_mode: str = "grouped",
    media_resolver: MediaResolver | None = None,
) -> str:
    """渲染一材多题（sub_questions）的正面子题列表。"""
    if not sub_questions:
        return ""
    parts: list[str] = []
    for idx, sub in enumerate(sub_questions, start=1):
        if not isinstance(sub, dict):
            continue
        raw_num = str(sub.get("number") or "").strip()
        num_label = raw_num if raw_num else (f"{idx}." if numbering_mode == "continuous" else f"({idx})")
        type_label = str(sub.get("type_label") or "").strip()
        badge = f'<span class="ink-sub-badge">{html.escape(type_label)}</span>' if type_label else ""
        stem_html = convert_markdown_to_anki_html(sub.get("stem"), media_resolver=media_resolver)
        opts_html = format_options_html(sub.get("options"), media_resolver=media_resolver)
        parts.append(
            f'<div class="ink-subq">'
            f'<div class="ink-subq-head"><span class="ink-subq-num">{html.escape(num_label)}</span>{badge}</div>'
            f'<div class="ink-subq-stem">{stem_html}</div>'
            f"{opts_html}"
            f"</div>"
        )
    if not parts:
        return ""
    return f'<div class="ink-subq-list">{"".join(parts)}</div>'


def format_sub_questions_back_html(
    sub_questions: list[dict[str, Any]] | None,
    *,
    numbering_mode: str = "grouped",
    media_resolver: MediaResolver | None = None,
) -> tuple[str, str]:
    """分别渲染一材多题的背面答案与解析片段，返回 `(answers_html, analyses_html)`。"""
    if not sub_questions:
        return "", ""
    ans_parts: list[str] = []
    ana_parts: list[str] = []
    for idx, sub in enumerate(sub_questions, start=1):
        if not isinstance(sub, dict):
            continue
        raw_num = str(sub.get("number") or "").strip()
        num_label = raw_num if raw_num else (f"{idx}." if numbering_mode == "continuous" else f"({idx})")
        ans = str(sub.get("answer") or "").strip()
        if ans:
            ans_html = convert_markdown_to_anki_html(ans, media_resolver=media_resolver, inline=True)
            ans_parts.append(
                f'<div class="ink-sub-ans"><span class="ink-subq-num">{html.escape(num_label)}</span> {ans_html}</div>'
            )
        ana = str(sub.get("analysis") or "").strip()
        if ana:
            ana_html = convert_markdown_to_anki_html(ana, media_resolver=media_resolver)
            ana_parts.append(
                f'<div class="ink-sub-ana"><div class="ink-subq-num">{html.escape(num_label)} 解析</div>{ana_html}</div>'
            )
    return "".join(ans_parts), "".join(ana_parts)


def _plain_excerpt(text: str, max_len: int = 42) -> str:
    cleaned = re.sub(r"!\[[^\]]*\]\([^)]*\)", "[图]", text or "")
    cleaned = re.sub(r"[`*_~=#>\[\]]+", " ", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) <= max_len:
        return cleaned
    return f"{cleaned[:max_len - 1]}…"


def format_question_fields(
    question: dict[str, Any],
    *,
    base_url: str,
    user_note: str = "",
    media_resolver: MediaResolver | None = None,
) -> dict[str, str]:
    """将同砚 Question JSON 转换为 `Inkmate Question` 笔记字段字典。"""
    qid = int(question["id"])
    uid = f"q:{qid}"
    type_label = str(question.get("type_label") or question.get("type") or "题目").strip()
    title_raw = str(question.get("title") or "").strip()
    source = str(question.get("source") or "").strip()
    region = str(question.get("region") or "").strip()
    year = question.get("year")
    difficulty = question.get("difficulty")

    # 浏览器排序展示标题
    title_pieces: list[str] = [f"[{type_label}]"]
    if year:
        title_pieces.append(str(year))
    if source:
        title_pieces.append(source)
    elif title_raw:
        title_pieces.append(title_raw)
    else:
        excerpt = _plain_excerpt(str(question.get("stem") or ""))
        if excerpt:
            title_pieces.append(excerpt)
    display_title = " ".join(title_pieces)

    # 顶部元信息徽章
    badges: list[str] = [f'<span class="ink-badge ink-badge-type">{html.escape(type_label)}</span>']
    if year:
        badges.append(f'<span class="ink-badge">{html.escape(str(year))}</span>')
    if region:
        badges.append(f'<span class="ink-badge">{html.escape(region)}</span>')
    if source:
        badges.append(f'<span class="ink-badge ink-badge-source">{html.escape(source)}</span>')
    if isinstance(difficulty, (int, float)) and difficulty > 0:
        stars = "★" * min(5, max(1, int(round(difficulty))))
        badges.append(f'<span class="ink-badge ink-badge-diff">{stars}</span>')
    knowledge_list = question.get("knowledge") if isinstance(question.get("knowledge"), list) else []
    for kp in knowledge_list[:5]:
        kp_str = str(kp).strip()
        if kp_str:
            badges.append(f'<span class="ink-badge ink-badge-kp">{html.escape(kp_str)}</span>')
    meta_html = "".join(badges)

    # 正面：题干 + 选项 + 一材多题子题
    stem_parts: list[str] = []
    if title_raw:
        stem_parts.append(f'<div class="ink-q-title">{html.escape(title_raw)}</div>')
    stem_html = convert_markdown_to_anki_html(question.get("stem"), media_resolver=media_resolver)
    if stem_html:
        stem_parts.append(stem_html)
    opts_html = format_options_html(question.get("options"), media_resolver=media_resolver)
    if opts_html:
        stem_parts.append(opts_html)

    sub_questions = question.get("sub_questions") if isinstance(question.get("sub_questions"), list) else []
    numbering_mode = str(question.get("numbering_mode") or "grouped")
    sub_front = format_sub_questions_front_html(
        sub_questions,
        numbering_mode=numbering_mode,
        media_resolver=media_resolver,
    )
    if sub_front:
        stem_parts.append(sub_front)

    # 背面答案
    sub_ans_html, sub_ana_html = format_sub_questions_back_html(
        sub_questions,
        numbering_mode=numbering_mode,
        media_resolver=media_resolver,
    )
    ans_parts: list[str] = []
    main_ans = convert_markdown_to_anki_html(question.get("answer"), media_resolver=media_resolver)
    if main_ans:
        ans_parts.append(main_ans)
    if sub_ans_html:
        ans_parts.append(sub_ans_html)

    # 背面解析（含主解析、多解、子题解析、译文、九科动态块）
    ana_parts: list[str] = []
    main_ana = convert_markdown_to_anki_html(question.get("analysis"), media_resolver=media_resolver)
    if main_ana:
        ana_parts.append(main_ana)

    methods = question.get("analysis_methods") if isinstance(question.get("analysis_methods"), list) else []
    for idx, method_md in enumerate(methods, start=1):
        rendered_m = convert_markdown_to_anki_html(method_md, media_resolver=media_resolver)
        if rendered_m:
            ana_parts.append(
                f'<div class="ink-extra-block"><div class="ink-extra-title">解法 {idx}</div>{rendered_m}</div>'
            )

    if sub_ana_html:
        ana_parts.append(sub_ana_html)

    translation = convert_markdown_to_anki_html(question.get("translation"), media_resolver=media_resolver)
    if translation:
        ana_parts.append(f'<div class="ink-extra-block"><div class="ink-extra-title">译文</div>{translation}</div>')

    extra_blocks = question.get("extra_blocks") if isinstance(question.get("extra_blocks"), dict) else {}
    for key, val in extra_blocks.items():
        rendered_blk = convert_markdown_to_anki_html(val, media_resolver=media_resolver)
        if rendered_blk:
            label = _EXTRA_BLOCK_LABELS.get(str(key), str(key))
            ana_parts.append(
                f'<div class="ink-extra-block"><div class="ink-extra-title">{html.escape(label)}</div>{rendered_blk}</div>'
            )

    note_html = convert_markdown_to_anki_html(user_note, media_resolver=media_resolver) if user_note else ""
    deep_link = f"{base_url.rstrip('/')}/question/{qid}"

    return {
        "InkmateUID": uid,
        "Title": display_title,
        "Meta": meta_html,
        "Stem": "\n".join(stem_parts),
        "Answer": "\n".join(ans_parts),
        "Analysis": "\n".join(ana_parts),
        "UserNote": note_html,
        "DeepLink": deep_link,
        "UpdatedAt": str(question.get("updated_at") or ""),
    }


def format_knowledge_card_fields(
    card: dict[str, Any],
    *,
    base_url: str,
    space_name: str = "",
    media_resolver: MediaResolver | None = None,
) -> dict[str, str]:
    """将同砚 KnowledgeCardDetail JSON 转换为 `Inkmate Knowledge Card` 笔记字段字典。"""
    cid = int(card["id"])
    uid = f"kc:{cid}"
    title = str(card.get("title") or f"知识卡片 #{cid}").strip()
    kind_raw = str(card.get("kind") or "").strip()
    kind_label = _KIND_LABELS.get(kind_raw, kind_raw or "知识卡片")
    kp_name = str(card.get("kp_name") or "").strip()

    badges: list[str] = [f'<span class="ink-badge ink-badge-type">{html.escape(kind_label)}</span>']
    if space_name:
        badges.append(f'<span class="ink-badge">{html.escape(space_name)}</span>')
    if kp_name:
        badges.append(f'<span class="ink-badge ink-badge-kp">{html.escape(kp_name)}</span>')

    summary_html = convert_markdown_to_anki_html(card.get("summary"), media_resolver=media_resolver)

    body_parts: list[str] = []
    main_body = convert_markdown_to_anki_html(card.get("body"), media_resolver=media_resolver)
    if main_body:
        body_parts.append(main_body)

    segments = card.get("segments") if isinstance(card.get("segments"), list) else []
    sorted_segments = sorted(
        (seg for seg in segments if isinstance(seg, dict)),
        key=lambda s: int(s.get("position") or 0),
    )
    for seg in sorted_segments:
        seg_title = str(seg.get("title") or "").strip()
        seg_body = convert_markdown_to_anki_html(seg.get("body"), media_resolver=media_resolver)
        if not seg_title and not seg_body:
            continue
        title_el = f'<div class="ink-seg-title">{html.escape(seg_title)}</div>' if seg_title else ""
        body_parts.append(f'<div class="ink-seg">{title_el}<div class="ink-seg-body">{seg_body}</div></div>')

    rel_parts: list[str] = []
    prereqs = card.get("prerequisites") if isinstance(card.get("prerequisites"), list) else []
    if prereqs:
        chips = "".join(
            f'<span class="ink-rel-chip">{html.escape(str(r.get("title") or ""))}</span>'
            for r in prereqs
            if isinstance(r, dict) and r.get("title")
        )
        if chips:
            rel_parts.append(f'<div class="ink-rel-row"><span class="ink-rel-label">前置知识</span>{chips}</div>')

    deps = card.get("dependents") if isinstance(card.get("dependents"), list) else []
    if deps:
        chips = "".join(
            f'<span class="ink-rel-chip">{html.escape(str(r.get("title") or ""))}</span>'
            for r in deps
            if isinstance(r, dict) and r.get("title")
        )
        if chips:
            rel_parts.append(f'<div class="ink-rel-row"><span class="ink-rel-label">后续延伸</span>{chips}</div>')

    deep_link = f"{base_url.rstrip('/')}/knowledge?card={cid}"

    return {
        "InkmateUID": uid,
        "Title": title,
        "KindBadge": "".join(badges),
        "Summary": summary_html,
        "Body": "\n".join(body_parts),
        "Relations": "".join(rel_parts),
        "DeepLink": deep_link,
        "Revision": str(card.get("revision") or ""),
    }


def format_vocab_fields(
    entry: dict[str, Any],
    *,
    base_url: str,
) -> dict[str, str]:
    """将同砚 VocabEntry JSON 转换为 `Inkmate Vocab` 笔记字段字典。"""
    headword = str(entry.get("headword") or "").strip().lower()
    word = str(entry.get("word") or headword).strip()
    uid = f"vocab:{headword}"

    phonetic_uk = str(entry.get("phonetic_uk") or "").strip()
    phonetic_us = str(entry.get("phonetic_us") or "").strip()
    pos = str(entry.get("pos") or "").strip()
    meaning_zh = str(entry.get("meaning_zh") or "").strip()

    collocations_raw = entry.get("collocations") if isinstance(entry.get("collocations"), list) else []
    collocations_items = [str(c).strip() for c in collocations_raw if str(c).strip()]
    if collocations_items:
        collocations_html = (
            '<ul class="ink-colloc-list">'
            + "".join(f"<li>{html.escape(item)}</li>" for item in collocations_items)
            + "</ul>"
        )
    else:
        collocations_html = ""

    level_raw = entry.get("level_tags") if isinstance(entry.get("level_tags"), list) else []
    level_items = [str(t).strip() for t in level_raw if str(t).strip()]
    level_html = "".join(f'<span class="ink-badge ink-badge-level">{html.escape(tag)}</span>' for tag in level_items)

    context_raw = str(entry.get("context_sentence") or "").strip()
    if context_raw:
        # 温和突出例句中的目标词（大小写不敏感、整词匹配）
        escaped_ctx = html.escape(context_raw, quote=False)
        target = re.escape(html.escape(word, quote=False))
        if target:
            context_html = re.sub(
                rf"\b({target})\b",
                r'<mark class="ink-word-hl">\1</mark>',
                escaped_ctx,
                flags=re.IGNORECASE,
            )
        else:
            context_html = escaped_ctx
    else:
        context_html = ""

    ai_note_html = convert_markdown_to_anki_html(entry.get("ai_note")) if entry.get("ai_note") else ""
    mastered_flag = "1" if bool(entry.get("mastered")) else ""
    deep_link = f"{base_url.rstrip('/')}/question?vocab={urllib.parse.quote(headword)}"

    return {
        "InkmateUID": uid,
        "Word": word,
        "Headword": headword,
        "PhoneticUK": phonetic_uk,
        "PhoneticUS": phonetic_us,
        "POS": pos,
        "MeaningZh": meaning_zh,
        "Collocations": collocations_html,
        "ContextSentence": context_html,
        "AINote": ai_note_html,
        "LevelTags": level_html,
        "Mastered": mastered_flag,
        "DeepLink": deep_link,
        "UpdatedAt": str(entry.get("updated_at") or ""),
    }

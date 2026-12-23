# `inkmate` Agent Skill（同砚 AI 助手技能包）

本目录提供符合开放 Agent Skills 规范（`SKILL.md` + `references/`）的**同砚（Inkmate / tiku）官方技能包**，与 `@inkmate/mcp-server` 配合使用，使 AI 助手能够稳定掌握：

- 录题前的强制相似题查重与可写空间/目录校验流程；
- 同砚专属 Markdown + LaTeX 语法（`$...$`、`$$...$$`、`\ce`、`\pu`、`~~波浪线~~`、`==着重号==`、`++下划线++`、`> 材料引文`、`____` / `__1__` 挖空）；
- 一材多题 `sub_questions` 与 `grouped` / `continuous` 编号规则；
- 九科（+ 通用画像）`extra_blocks` 动态块键名规范；
- 知识卡片 `[[卡片标题]]` 双链与乐观锁更新（`revision`）；
- 云端英语生词本同步、错题巩固组卷、Word（`.docx`）导出与在线分享。

---

## 目录结构

```text
packages/agent-skill/
├── SKILL.md                      # 技能入口指令（YAML frontmatter + 标准工作流）
├── references/
│   └── inkmate-syntax.md         # 同砚完整语法、一材多题与九科动态块参考手册
└── README.md
```

---

## 安装方式

请先按 [`packages/mcp-server/README.md`](../mcp-server/README.md) 配置好 `@inkmate/mcp-server`，然后将本目录（`SKILL.md` 与 `references/`）复制到对应 AI 客户端的技能目录中：

### 1. Antigravity

复制到项目级 `.agents/skills/inkmate/` 或全局技能目录：

```bash
mkdir -p .agents/skills/inkmate
cp -r packages/agent-skill/SKILL.md packages/agent-skill/references .agents/skills/inkmate/
```

### 2. Claude Code

复制到项目级 `.claude/skills/inkmate/` 或用户全局 `~/.claude/skills/inkmate/`：

```bash
mkdir -p ~/.claude/skills/inkmate
cp -r packages/agent-skill/SKILL.md packages/agent-skill/references ~/.claude/skills/inkmate/
```

### 3. OpenAI Codex CLI / Cursor / 其他兼容 `SKILL.md` 的助手

将 `packages/agent-skill` 目录软链接或复制到对应工具的 `skills/inkmate` 目录即可自动加载（例如 `~/.codex/skills/inkmate` 或 `.cursor/skills/inkmate`）。

---

## 示例指令

安装 MCP Server 与本 Skill 后，可以直接向 AI 助手发起如下请求：

- “帮我把下面这道高中数学导数大题整理成同砚格式，先查重再录入我的「导数专题」目录。”
- “查看我同砚错题本里最近关于电磁感应的 5 道错题，补充 2 道相似变式题，导出带答案解析的 Word 文件到 `./electromagnetism-review.docx`。”
- “把这篇英语阅读里的 6 个高频熟词生义词条收录到我的同砚云端生词本。”
- “在数学空间里为「拉格朗日中值定理」创建一张知识卡片，并在正文中双链到 `[[罗尔定理]]` 与 `[[费马引理]]`。”

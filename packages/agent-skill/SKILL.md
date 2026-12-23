---
name: inkmate
description: 使用 @inkmate/mcp-server 与同砚（Inkmate / tiku）题库协作：查重搜题、按同砚富文本与 LaTeX 语法整理并录入题目（含一材多题与九科动态块）、维护知识卡片与 [[双链]]、同步云端英语生词本、以及从错题本组卷导出 Word (.docx) 或生成在线分享链接。
---

# 同砚（Inkmate / tiku）AI 协作工作流

当用户要求在同砚（Inkmate / tiku）中**查题、查重、录题、整理讲义、沉淀知识卡片、收录英语生词、复盘错题或导出试卷/分享链接**时，严格按本技能指导调用 `@inkmate/mcp-server` 提供的工具与资源。

> 语法细节速查见 [references/inkmate-syntax.md](./references/inkmate-syntax.md)；编写题干、解析、一材多题、`extra_blocks` 或 `[[双链]]` 之前务必先查阅该参考文档。

---

## 1. 会话初始化与空间/目录定位

在执行任何**写入**操作（建目录、录题、写卡片）之前：

1. 若尚未确认连接与账号，先调用 `inkmate_get_me` 校验令牌或桌面端桥接状态。
2. 调用 `inkmate_list_spaces` 获取空间列表（或读取资源 `inkmate://spaces`）：
   - 核对目标空间的 `readonly` 与 `is_public` 字段：**只读空间禁止写入**，如用户未指定空间，优先选择可写私有空间并向用户确认。
   - 记录空间的 `domain_profile_key`（如 `math`、`chinese`、`english`、`physics`、`chemistry`、`biology`、`politics`、`history`、`geography`），据此决定公式规范与 `extra_blocks` 动态块键名。
3. 调用 `inkmate_get_catalog_tree`（`module: "question"` 或 `"knowledge"`）查看目录结构；若目标章节目录不存在，调用 `inkmate_create_catalog` 新建后再写入。

---

## 2. 搜题与录题防重工作流（强制查重）

**严禁未经查重直接调用 `inkmate_create_question`！**

1. **提取题干核心特征**：去掉题号与多余空白，保留最核心的设问或公式片段。
2. **相似题查重**：调用 `inkmate_find_similar_questions(text, space_id)`（必要时辅以 `inkmate_search_questions` 按关键词/知识点检索）。
3. **判定是否重复**：
   - 若命中完全相同或实质重复题目，先向用户汇报已存在的题目 ID 与目录，询问是否跳过或仅做补充；
   - 若无重复（或用户明确要求入库变式题），进入第 3 节规范化录题流程。

---

## 3. 题目格式化与安全入库

严格依据 [references/inkmate-syntax.md](./references/inkmate-syntax.md) 构造 `inkmate_create_question` 参数：

- **题型原型与显示名**：
  - `type` 必须是 7 种底层原型之一：`single` / `multiple` / `judge` / `blank` / `proof` / `calc` / `answer`。
  - 细分业务题型（如“完形填空”“七选五”“现代文阅读”“工艺流程”“实验探究”）放入 `type_label`。
- **公式与学科边界**：
  - 数理化生：行内公式用 `$...$`，独立推导用 `$$...$$`，化学式/方程式用 `$\ce{...}$`，物理量单位用 `$\pu{...}$`。
  - 语文、英语、政史地等文科：普通正文、年份、序号与英文货币（如 `$50`）**不要**用 `$...$` 包裹。
- **正文富文本与挖空**：
  - 重点标注用 `~~波浪线~~`、`==着重号==`、`++下划线++`；材料/古诗文引文行首用 `> `。
  - 常规填空用 `____`；带编号挖空用 `__1__`～`__99__`（详见参考文档）。
- **一材多题（复合题）**：
  - 顶层 `stem` 放共用材料/情境，各小问放入 `sub_questions` 数组。
  - 解答大题、现代文/文言文阅读、材料分析题设 `numbering_mode: "grouped"`；英语完形填空、七选五、语法填空设 `numbering_mode: "continuous"`。
  - 七选五、选词填空等共享候选池可直接放在顶层 `options` 数组。
- **九科动态块 `extra_blocks`**：
  - 仅填写与当前学科匹配的键名：`approach`、`commentary`、`scoring_rubric`、`literary_translation`、`appreciation`、`language_notes`。
- **知识关联**：
  - 填好 `knowledge`（知识点数组）、`tags`（方法/题型标签）、`difficulty`（1–5）和 `source`（来源）。
  - 解析或评注中可直接使用 `[[卡片标题]]` 关联已有知识卡片。

入库后向用户简洁回报：**新题 ID、所属目录、题型、知识点标签**。

---

## 4. 知识卡片沉淀与 `[[双链]]` 维护

1. 先调用 `inkmate_list_knowledge_cards(space_id, q)` 检查同名或相近卡片，避免产生重复卡片。
2. **更新已有卡片**：必须先调用 `inkmate_get_knowledge_card(id)` 获取最新正文与 `revision` 版本号，再用 `inkmate_upsert_knowledge_card({ id, revision, ... })` 增量更新，防止乐观锁冲突覆盖用户手改内容。
3. **新建卡片**：调用 `inkmate_upsert_knowledge_card({ space_id, catalog_id, title, kind, summary, kp_name, body })`。
4. **双链规范**：正文引用其他卡片时使用单行闭合的 `[[卡片标题]]`（不可跨行、不可为空）。

---

## 5. 云端英语生词本同步

- 查词或拉取近期生词：调用 `inkmate_list_vocab`（支持 `q`、`mastered`、`updated_since`）或读取资源 `inkmate://vocab`。
- 收录或更新生词：调用 `inkmate_upsert_vocab`，必填 `headword`（标准词元，如 `derivative`）与 `meaning_zh`；尽量补全 `pos`、`phonetic_uk`/`phonetic_us`、`collocations`、`level_tags`、`context_sentence` 与 `ai_note`（熟词生义/语境用法）。

---

## 6. 错题复习组卷、Word 导出与在线分享

1. 调用 `inkmate_list_favorites({ kind: "wrong", include_questions: true })` 或读取 `inkmate://mistakes` 获取错题与用户错因备注（`note`）。
2. 根据用户指定的知识点、题量或薄弱环节筛选题目；若需强化训练，可对核心错题调用 `inkmate_find_similar_questions` 挑选变式题补足题单。
3. 按用户需求交付成品：
   - **导出 Word（含原生可编辑 OMML 公式）**：调用 `inkmate_export_docx({ question_ids, title, with_answer, output_path })`。若用户需要本地文件，传入明确 `.docx` 路径；若仅需在线传输，省略 `output_path` 获取 base64 与 SHA-256 摘要。
   - **生成在线分享链接**：调用 `inkmate_create_share({ question_ids, title, expires_in_days })`，将返回的分享链接与题量汇总给用户。

---

## 7. 常见异常处理原则

- `not_connected` / `invalid_token`：提醒用户检查 `INKMATE_BASE_URL` + `INKMATE_TOKEN`，或确认本机同砚 Electron 桌面端已启动。
- `insufficient_scope`：向用户说明响应中提示的 `required_scope`，引导在同砚个人中心重新生成包含该权限的 PAT。
- `readonly_space`：说明目标空间为只读/公开空间，改选可写私有空间后再操作。
- `not_found`：核实 `space_id` / `catalog_id` / `id` 是否属于当前账号可见范围，切勿反复猜测无权访问的 ID。

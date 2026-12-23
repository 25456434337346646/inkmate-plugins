# 同砚 Obsidian 插件（`@inkmate/obsidian-plugin`）

同砚（Inkmate / `tiku`）官方开源 Obsidian 社区插件，零外部构建依赖，全面对接同砚 Open API v1（`/api/open/v1/*`）。支持将同砚知识卡片以标准 Markdown + YAML Frontmatter 与 `[[双链]]` 形式双向同步到 Obsidian 库中，支持在笔记内嵌入同砚题目卡片，并支持将 Obsidian 笔记一键推题入库。

## 核心能力

1. **三种灵活连接方式**
   - **桌面端本机桥接（推荐，零配置）**：在 Obsidian 桌面端自动探测本机运行中的同砚 Electron 桌面版 `local-bridge.json`（支持 `TIKU_DATA_DIR` / `SJEP_DATA_DIR` 与 macOS / Windows / Linux 默认数据目录）。
   - **个人访问令牌（Web PAT，`tku_`）**：在同砚网页版或自部署版个人中心生成 `tku_` 令牌，填入设置页即可使用。
   - **OAuth2 PKCE 浏览器一键授权**：通过 Obsidian 协议回调 `obsidian://inkmate-callback`（`registerObsidianProtocolHandler("inkmate-callback", ...)`）安全完成 S256 PKCE 授权。
2. **知识卡片 `[[双链]]` 双向同步（含冲突保护）**
   - 按 `<同步目录>/<空间名>/<卡片标题>.md` 组织笔记，默认目录为 `Inkmate/Knowledge`。
   - 标准 YAML Frontmatter：`inkmate_id`、`space_id`、`catalog_id`、`kind`、`revision`、`kp_name`、`summary`、`prerequisites`、`synced_at`。
   - 完整保留正文 `[[卡片标题]]` 双链与 LaTeX 公式，并将卡片 `segments` 渲染为结构化的 `## [kind] Title` 二级段落。
   - 支持将本地修改通过 `PATCH /api/open/v1/knowledge/{id}`（携带 `revision`）推回同砚，或通过 `POST /api/open/v1/knowledge` 创建新卡片。
   - **零静默覆盖冲突保护**：若远端 `revision` 自上次同步后发生变更，且本地笔记也有修改，插件绝不覆盖原文件，而是自动生成 `<卡片标题>.conflict-<时间戳>.md` 冲突副本供手动比对合并。
3. **题目嵌入与「插入同砚题目」检索弹窗**
   - 支持 ` ```inkmate-question ` 代码块（接受 `id: 123`、`ids: 123, 124` 或 `keyword: 洛必达`、`limit: 3`、`show_answer: true`），渲染题干、选项与可折叠的 `<details><summary>查看答案与解析</summary>...</details>`。
   - 支持行内 `[[tiku:123]]` 与 `[[tiku:123|例题1]]` 引用（点击展开题卡或自动展开）。
   - 命令面板提供「**插入同砚题目**」弹窗，可按空间/关键词/题号搜索并一键插入代码块或行内引用。
4. **Markdown 笔记一键推题入库**
   - 解析当前笔记的 Frontmatter（`catalog_id`、`type`、`difficulty`、`knowledge`、`tags`、`source` 等）以及结构化章节（`# 题干` / `## 选项` / `## 答案` / `## 解析`）或简易 `---` 分隔格式。
   - 推送至 `POST /api/open/v1/questions`，成功后自动将 `inkmate_question_id` 写回笔记 Frontmatter，防止误操作重复入库。

## 安装与构建

### 1. 本地构建（无需安装任何外部 npm 依赖，需 Node 22+）

```bash
npm run build --workspace=@inkmate/obsidian-plugin
```

构建完成后，`packages/obsidian-plugin/dist/` 目录中会生成完整的 Obsidian 插件文件：

- `dist/main.js`（自包含 CommonJS 入口）
- `dist/manifest.json`
- `dist/versions.json`
- `dist/styles.css`

### 2. 安装到 Obsidian 库

1. 在你的 Obsidian 库目录下创建文件夹：`<你的Vault>/.obsidian/plugins/inkmate-sync/`
2. 将 `dist/main.js`、`dist/manifest.json`、`dist/styles.css`（及 `dist/versions.json`）复制到该文件夹中。
3. 打开 Obsidian → 设置 → 第三方插件 → 刷新并启用「**同砚 Inkmate**」。

## 使用示例

### 嵌入同砚题目代码块

````markdown
```inkmate-question
id: 1024
```
````

按关键词动态检索并默认展开解析：

````markdown
```inkmate-question
keyword: 洛必达法则
limit: 2
show_answer: true
```
````

### 行内引用题目

```markdown
参考经典例题 [[tiku:1024]] 或带自定义标题 [[tiku:1024|高数极限压轴题]]。
```

### Markdown 笔记推题入库模板

支持显式标题分段：

```markdown
---
catalog_id: 12
type: single
difficulty: 3
knowledge:
  - 导数与微分
  - 洛必达法则
tags:
  - 高考模拟
source: 2026 模拟卷
---

# 题干

求极限 $\lim_{x \to 0} \frac{\sin x}{x}$ 的值为（ ）。

## 选项

- A. $0$
- B. $1$
- C. $\infty$
- D. 不存在

## 答案

B

## 解析

由第一重要极限或洛必达法则可得 $\lim_{x \to 0} \frac{\sin x}{x} = 1$。
```

也支持 `---` 简易分隔（依次为 题干 / 答案 / 解析，或在题干与答案间插入选项段）：

```markdown
---
catalog_id: 12
type: answer
difficulty: 4
---

证明：若 $f(x)$ 在 $[a,b]$ 上连续，在 $(a,b)$ 内可导且 $f(a)=f(b)$，则存在 $\xi \in (a,b)$ 使 $f'(\xi)=0$。

---

见证明过程

---

由闭区间连续函数的最值定理与费马引理可证。
```

在命令面板执行「**将当前笔记作为题目推送至同砚题库**」后，插件会自动向 Frontmatter 写入 `inkmate_question_id: <新题号>`，再次触发时将自动提示并阻止重复推题。

## 常用命令列表

- **双向同步同砚知识卡片**（同步亦可通过左侧功能区书本图标一键触发）
- **仅拉取同砚知识卡片到本地**
- **推送当前笔记为同砚知识卡片**
- **插入同砚题目**
- **将当前笔记作为题目推送至同砚题库**
- **检测同砚连接状态**
- **通过浏览器 OAuth2 登录同砚**

## 自动化测试

```bash
npm test --workspace=@inkmate/obsidian-plugin
```

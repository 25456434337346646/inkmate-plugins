# 同砚剪题助手（`@inkmate/browser-extension`）

面向 **Microsoft Edge**、**Google Chrome** 与 **Mozilla Firefox**（Manifest V3）的同砚（Inkmate / `tiku`）官方开源剪题与生词收集浏览器扩展，零外部运行时与构建依赖。

## 核心能力

- **区域截图剪题（`Alt+Shift+Q`）**：任意网页拖拽框选题目区域，在 MV3 Service Worker 内通过 `OffscreenCanvas` 高清裁剪；同时支持剪贴板 `Ctrl/⌘+V` 贴图与本地选图。
- **网页 DOM 无损抓公式（`Alt+Shift+S`，0 点数）**：自动识别网页中的 **KaTeX**、**MathJax v2 / v3**、**MathML** 与 **公式图片（`data-latex` / `data-tex` / `alt`）**，直接还原为标准 `$...$` / `$$...$$` Markdown，无需截图、零 AI 点数消耗。
- **双模式 AI 识图（隐私严格隔离）**：
  - **Mode A · 同砚云端识图**：调用同砚 `POST /api/open/v1/ai/ocr`，开箱即用，支持单图多题拆分，识别后明确展示消耗的同砚点数。
  - **Mode B · 自带第三方视觉 API（BYOK）**：支持 OpenAI、Google Gemini（OpenAI 兼容）、通义千问（DashScope）、DeepSeek / 兼容中转及本机 Ollama / vLLM。
    - **安全承诺**：第三方 `API Key` **仅存储于本机 `chrome.storage.local`（绝不写入 `chrome.storage.sync` 云端同步）**；识图与连通性测试请求由扩展后台 **直接发送至您配置的第三方 `Base URL`**，**绝不经过或代理至同砚服务器**。
- **实时相似题查重**：输入或识别题干时自动调用 `POST /api/open/v1/questions/similar`，入库前给出重复题提醒。
- **一键上传配图与入库**：支持空间/目录树与常用固定目录（`pinned_catalog_ids`）快选、在线新建目录、实时 Markdown / 公式预览，一键上传截图配图并保存到同砚题库。
- **划词收英语生词**：右键或侧边栏一键捕获英文单词及所在完整语境例句，存入同砚云端生词本（`PUT /api/open/v1/practice/vocab`）。
- **Overleaf 联动**：自动检测 Overleaf（CodeMirror 6 / Monaco / CodeMirror 5 / textarea）并一键插入标准 LaTeX 题目片段。

## 本地构建

在仓库根目录执行：

```bash
npm run build --workspace=@inkmate/browser-extension
```

构建产物位于 `packages/browser-extension/dist/`：

- `dist/edge` —— Microsoft Edge（MV3 Side Panel）
- `dist/chrome` —— Google Chrome（MV3 Side Panel）
- `dist/firefox` —— Mozilla Firefox 115+（MV3 `sidebar_action`）

## 浏览器安装指南

### Microsoft Edge

1. 地址栏打开 `edge://extensions/`。
2. 打开左侧或右上角的 **开发人员模式**。
3. 点击 **加载解压缩的扩展**，选择 `packages/browser-extension/dist/edge`。
4. 点击工具栏「砚」图标打开侧边栏，或点击 ⚙ 进入设置页配置连接。

### Google Chrome

1. 地址栏打开 `chrome://extensions/`。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择 `packages/browser-extension/dist/chrome`。
4. 建议在扩展栏将「同砚剪题助手」固定，点击即可呼出右侧边栏。

### Mozilla Firefox（115+）

1. 地址栏打开 `about:debugging#/runtime/this-firefox`。
2. 点击 **临时载入附加组件…**，选择 `packages/browser-extension/dist/firefox/manifest.json`。
3. 在 Firefox 侧栏切换器中选择「同砚剪题助手」或点击工具栏图标打开侧栏。

## 连接配置（三种方式任选其一）

点击侧边栏右上角 **⚙ 设置**：

1. **个人访问令牌（PAT `tku_`）**：在同砚网页端「个人中心 → 开放接口 / 访问令牌」生成令牌并填入服务地址与令牌。
2. **公开 OAuth2 + PKCE 一键登录**：将设置页展示的 `Redirect URI` 登记到同砚 OAuth 公开客户端后点击「发起 PKCE 授权登录」。
3. **同砚桌面端本机直连**：在设置页直接粘贴或导入同砚桌面端数据目录中的 `local-bridge.json`（纯本机解析，不上传）。

> 所有令牌与第三方 `API Key` 均严格保存在本机 `chrome.storage.local`，不会随浏览器账号同步到云端。

## 快捷键与右键菜单

- `Alt+Shift+Q`：框选当前网页区域截图剪题到同砚
- `Alt+Shift+S`：无损提取当前网页选中内容与公式（0 点数）
- 网页右键菜单：
  - **框选截图剪题到同砚**
  - **将选中内容剪题到同砚**
  - **收藏生词到同砚云端生词本**

## 运行自动化测试

```bash
npm test --workspace=@inkmate/browser-extension
```

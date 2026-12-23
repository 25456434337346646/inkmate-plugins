# 同砚（Inkmate / tiku）公开插件生态

面向同砚（`tiku`）网站版、自部署版与 Electron 桌面版的官方开源公开插件集合（MIT 协议）。全部插件通过标准 Open API v1（`/api/open/v1/*`）与同砚通信，支持个人访问令牌（`tku_`）、公开 OAuth2 + PKCE 授权以及桌面端 `local-bridge.json` 本机直连。

## 插件清单

| 包目录 | 插件名 | 适用宿主 | 核心能力 |
| --- | --- | --- | --- |
| `packages/sdk` | `@inkmate/sdk` | Node.js / 浏览器 / Electron | 零运行时依赖公共 SDK：PAT / PKCE / 桌面桥接发现、Open API v1 全量方法、中文错误码映射 |
| `packages/mcp-server` | `@inkmate/mcp-server` | Claude / Cursor / Antigravity / Codex / Cherry Studio | 标准 MCP Server（stdio + Streamable HTTP），16 项题库/卡片/生词/错题/导出与分享工具、3 项只读资源与 2 套提示词模板 |
| `packages/agent-skill` | `inkmate` Skill | 兼容 `SKILL.md` 的 AI 助手 | 同砚富文本、一材多题与九科动态块规范及防错工作流 |
| `packages/browser-extension` | `同砚剪题助手` | Edge / Chrome / Firefox (MV3) | 区域截屏/DOM 无损抓公式、双模式 AI 识图（同砚云端 + 本机直连自带第三方 API Key）、相似题查重、划词收英语生词、Overleaf LaTeX 插入 |
| `packages/office-addin` | `同砚 Word / WPS 加载项` | Microsoft Word 2019+/365 & WPS | 一套侧边栏 UI 双端复用：搜题、原生 OMML 公式 + 配图一键插入（Flat OPC OOXML）、选中旧卷题目反向入库 |
| `python-plugins/anki-addon` | `同砚 Anki 同步插件` | Anki Desktop / AnkiDroid / AnkiMobile | 增量同步错题本、收藏、专题题单、知识卡片与云端英语生词本（支持 `updated_since` 与删除墓碑、自动拉取图片、同砚纸面卡面模板） |
| `packages/obsidian-plugin` | `同砚 Obsidian 插件` | Obsidian 桌面端 | 知识卡片 `[[双链]]` 双向同步（带 Frontmatter 与冲突保护）、`[[tiku:ID]]` 题目引用与 Markdown 推题入库 |

## 快速验证

```bash
npm run build
npm test
```

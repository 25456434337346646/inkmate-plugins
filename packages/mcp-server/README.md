# `@inkmate/mcp-server` — 同砚（Inkmate / tiku）官方 MCP Server

面向 **同砚（Inkmate / tiku）** 网站版、自部署版与 Electron 桌面端的官方 Model Context Protocol（MCP）服务端。基于 Node.js 22 原生能力与 `@inkmate/sdk` 实现，**零第三方运行时依赖**，完整支持 MCP `2024-11-05` / `2025-03-26` 协议、**stdio（行分隔 NDJSON + `Content-Length` 双帧格式）** 与 **Streamable HTTP（`POST /mcp`）** 两种传输模式。

---

## 一、核心能力一览

### 1. 工具（Tools，共 16 项）

| 工具名 | 权限性质 | 说明 |
| --- | --- | --- |
| `inkmate_get_me` | 只读 | 校验连接状态，获取当前同砚账号信息 |
| `inkmate_list_spaces` | 只读 | 列出可访问空间（含只读/公开状态与学科领域画像 `domain_profile_key`） |
| `inkmate_get_catalog_tree` | 只读 | 获取指定空间和模块的目录树与题量统计 |
| `inkmate_create_catalog` | 写入 | 在可写空间下新建目录或子目录 |
| `inkmate_search_questions` | 只读 | 按空间、目录、关键词、知识点、标签、题型、难度分页搜题 |
| `inkmate_get_question` | 只读 | 获取单题完整正文、选项、子题、答案、多解法解析与动态块 |
| `inkmate_find_similar_questions` | 只读 | 按题干文本进行相似题查重（录题前强烈建议先调用） |
| `inkmate_create_question` | 写入 | 录入结构化新题（支持 LaTeX、富文本标记、一材多题与九科动态块） |
| `inkmate_list_knowledge_cards` | 只读 | 检索同砚知识卡片列表 |
| `inkmate_get_knowledge_card` | 只读 | 获取知识卡片详情、分段、`revision` 版本号与前置/后继关联 |
| `inkmate_upsert_knowledge_card` | 写入 | 新建或按 `id` 增量更新知识卡片（支持 `[[卡片标题]]` 双链） |
| `inkmate_list_favorites` | 只读 | 拉取错题本（`kind: "wrong"`）或收藏夹（支持内嵌完整题目） |
| `inkmate_list_vocab` | 只读 | 读取或按 `updated_since` 增量拉取云端英语生词本 |
| `inkmate_upsert_vocab` | 写入 | 收录或更新云端英语生词本词条 |
| `inkmate_export_docx` | 导出/落盘 | 导出带原生可编辑 Word 公式（OMML）的 `.docx`（支持写入本地路径或返回 base64 摘要） |
| `inkmate_create_share` | 写入 | 为指定题目列表生成同砚在线分享链接 |

### 2. 资源（Resources，共 3 项）

- `inkmate://spaces`：当前账号可访问空间列表（JSON）
- `inkmate://mistakes`：错题本及完整题目正文与解析（JSON）
- `inkmate://vocab`：云端英语生词本词条（JSON）

### 3. 提示词模板（Prompts，共 2 项）

- `create-quiz-from-mistakes`：从错题本抽取薄弱题并可选补充相似题，输出巩固练习卷（支持分享链接 / `.docx` / Markdown）
- `format-question-to-inkmate`：将原始题目/OCR 草稿/一材多题按同砚语法规范化、查重并安全入库

---

## 二、两种连接方式

### 方式 A：Electron 桌面端零配置直连（推荐本地用户）

直接打开**同砚桌面端**即可！同砚启动后会在本机数据目录自动生成 `local-bridge.json`，`@inkmate/mcp-server` 会自动发现本机桥接端口与令牌，**无需填写任何环境变量**。

如需手动指定桥接文件路径，可设置 `INKMATE_BRIDGE_FILE=/path/to/local-bridge.json`。

### 方式 B：网站版 / 自部署版 PAT 令牌连接

1. 登录同砚网站版或自部署实例，前往 **个人中心 → 开发者 / 访问令牌（PAT）**，生成一枚 `tku_...` 令牌并勾选所需权限（如 `spaces:read`、`questions:read`、`questions:write`、`knowledge:read`、`knowledge:write`、`practice:read`、`practice:write`、`export:read`、`shares:write`）。
2. 在 MCP 客户端中配置以下两个环境变量：
   - `INKMATE_BASE_URL`：例如 `https://inkmate.work`（自部署请填写实际地址）
   - `INKMATE_TOKEN`：你的 `tku_...` 个人访问令牌

---

## 三、在主流 AI 客户端中配置

> 下方示例既可使用发布后的 `npx -y @inkmate/mcp-server`，也可直接指向本仓库编译后的 `node /path/to/inkmate-plugins/packages/mcp-server/dist/cli.js`。

### 1. Claude Desktop

编辑配置文件：
- macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows：`%APPDATA%\Claude\claude_desktop_config.json`

**桌面端零配置版：**

```json
{
  "mcpServers": {
    "inkmate": {
      "command": "npx",
      "args": ["-y", "@inkmate/mcp-server"]
    }
  }
}
```

**网站版 / 自部署 PAT 版：**

```json
{
  "mcpServers": {
    "inkmate": {
      "command": "npx",
      "args": ["-y", "@inkmate/mcp-server"],
      "env": {
        "INKMATE_BASE_URL": "https://inkmate.work",
        "INKMATE_TOKEN": "tku_你的个人访问令牌"
      }
    }
  }
}
```

### 2. Cursor

在项目根目录创建 `.cursor/mcp.json`（或全局 `~/.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "inkmate": {
      "command": "npx",
      "args": ["-y", "@inkmate/mcp-server"],
      "env": {
        "INKMATE_BASE_URL": "https://inkmate.work",
        "INKMATE_TOKEN": "tku_你的个人访问令牌"
      }
    }
  }
}
```

> 使用同砚桌面端时，删去 `env` 字段即可自动直连。

### 3. Antigravity

在 Antigravity MCP 配置文件（`mcp_config.json`）中添加：

```json
{
  "mcpServers": {
    "inkmate": {
      "command": "npx",
      "args": ["-y", "@inkmate/mcp-server"],
      "env": {
        "INKMATE_BASE_URL": "https://inkmate.work",
        "INKMATE_TOKEN": "tku_你的个人访问令牌"
      }
    }
  }
}
```

> 推荐同时安装 `packages/agent-skill` 中的 `inkmate` Skill，让 Agent 自动遵循同砚语法与录题前查重规范。

### 4. OpenAI Codex CLI

在 `~/.codex/config.toml` 中添加：

```toml
[mcp_servers.inkmate]
command = "npx"
args = ["-y", "@inkmate/mcp-server"]

# 网站版 / 自部署版填写以下两行；使用同砚桌面端直连时可省略：
[mcp_servers.inkmate.env]
INKMATE_BASE_URL = "https://inkmate.work"
INKMATE_TOKEN = "tku_你的个人访问令牌"
```

### 5. Cherry Studio

支持以下两种接入方式：

- **方式一（stdio 本地启动）**：打开 **设置 → MCP 服务器 → 添加服务器**，类型选择 `STDIO`，命令填 `npx`，参数填 `-y @inkmate/mcp-server`；连接网站版时在环境变量中添加 `INKMATE_BASE_URL` 与 `INKMATE_TOKEN`（桌面端留空即可）。
- **方式二（Streamable HTTP 远程/本地常驻）**：先在终端启动 HTTP 模式：

```bash
# 桌面端直连模式（默认监听 127.0.0.1:3846）
inkmate-mcp --http 3846

# 或网站版 PAT 模式
INKMATE_BASE_URL=https://inkmate.work INKMATE_TOKEN=tku_xxx inkmate-mcp --http 3846
```

然后在 Cherry Studio 中新建类型为 **Streamable HTTP** 的 MCP 服务器，URL 填写 `http://127.0.0.1:3846/mcp`。

---

## 四、本地开发与测试

```bash
# 在仓库根目录执行
npm run build --workspace=@inkmate/sdk
npm run build --workspace=@inkmate/mcp-server
npm test --workspace=@inkmate/mcp-server
```

直接以本仓库产物运行 CLI：

```bash
node packages/mcp-server/dist/cli.js --help
node packages/mcp-server/dist/cli.js --http 3846
```

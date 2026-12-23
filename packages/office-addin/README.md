# 同砚 Word / WPS 题库加载项（`@inkmate/office-addin`）

一套零外部构建依赖的侧边栏 Web UI，同时原生支持 **Microsoft Word（2019+ / 365，Office.js）** 与 **WPS 文字（WPS JS 加载项）**，并可在普通浏览器中独立预览和导出 `.docx`。

## 核心能力

1. **三种方式连接同砚（Open API v1）**
   - **个人访问令牌（PAT `tku_`）**：支持自定义同砚网站版或自部署实例地址。
   - **公开 OAuth2 + PKCE（S256）**：免 `client_secret` 安全授权，兼容 Word 对话框回调与手动粘贴授权码。
   - **同砚 Electron 桌面端本机直连**：支持点击自动探测本机 `local-bridge.json`（由本地 `dev-server` 仅在本机回环读取），或导入/手动填写 `http://127.0.0.1:<端口>` 与桥接令牌。
2. **搜题与多题篮子一键插入原生可编辑公式**
   - 按**题库空间**、**目录树**（高亮并置顶展示「★ 常用目录」`pinned_catalog_ids`）、**关键词**、**题型**与**难度**筛选。
   - 支持单题直插与多选篮子批量插入，提供 **「附带答案与解析」** 与 **「允许跳过缺失图片」** 两个开关。
   - 调用 `POST /api/open/v1/export/ooxml`（带 `include_docx_base64: true`）获取 Flat OPC XML（含原生 Word OMML `<m:oMath>` 可编辑公式与嵌入图片）：
     - **Microsoft Word**：通过 `Word.run(ctx => ctx.document.getSelection().insertOoxml(ooxml, "Replace"))` 原生插入光标处。
     - **WPS 文字**：优先走 `Selection.InsertXML` / `Range.InsertXML` / `InsertFile` 原生插入；遇到受限版本自动降级为干净 HTML 或一键下载原生公式 `.docx` 文件。
3. **选中文档题目反向入库**
   - 在 Word 或 WPS 中选中旧试卷题目后点击 **「读取文档选中内容」**，自动解析纯文本或 OOXML 段落（并将常见 OMML 公式节点还原为 LaTeX `$...$`）。
   - 自动识别题型（单选 / 多选 / 填空 / 判断 / 解答等）、提取 `A–G` 选项（支持单行多列与多行格式）、拆分 `答案` 与 `解析`。
   - 支持编辑预览、入库前调用 `POST /api/open/v1/questions/similar` 查相似题防重复，以及通过 `POST /api/open/v1/questions` 保存到目标私有空间与目录。

---

## 本地构建与启动

在仓库根目录执行：

```bash
# 构建 dist/taskpane/、dist/word-manifest.xml 与 dist/wps-addon/
npm run build --workspace=@inkmate/office-addin

# 运行自动化测试
npm test --workspace=@inkmate/office-addin

# 启动本地静态侧载服务（默认 http://127.0.0.1:38443）
npm run serve --workspace=@inkmate/office-addin
```

如需指定自托管 HTTPS 域名构建生产清单：

```bash
INKMATE_ADDIN_ORIGIN=https://addin.example.com npm run build --workspace=@inkmate/office-addin
```

---

## Microsoft Word（2019+ / 365）侧载指南

> Microsoft Word 要求加载项页面通过 **HTTPS** 提供服务。

### 1. 准备本地 HTTPS 证书并启动服务

使用 `mkcert`（推荐，浏览器与 Word 自动信任）：

```bash
mkcert -install
mkcert -cert-file localhost.pem -key-file localhost-key.pem 127.0.0.1 localhost
TLS_CERT=./localhost.pem TLS_KEY=./localhost-key.pem npm run serve --workspace=@inkmate/office-addin
```

### 2. 在 Word 中侧载 `dist/word-manifest.xml`

- **macOS Word**：
  将 `packages/office-addin/dist/word-manifest.xml` 复制到：
  ```bash
  ~/Library/Containers/com.microsoft.Word/Data/Documents/wef/inkmate-word-manifest.xml
  ```
  重启 Word，在「插入 → 加载项 → 我的加载项」或「开始」选项卡右侧点击 **「打开同砚题库」**。
- **Windows Word**：
  1. 新建一个本地共享文件夹（如 `C:\inkmate-addin`），将 `dist/word-manifest.xml` 放入其中并开启本机共享（例如 `\\localhost\inkmate-addin`）。
  2. 打开 Word → **文件 → 选项 → 信任中心 → 信任中心设置 → 受信任的加载项目录**，添加该网络路径并勾选「在菜单中显示」。
  3. 重启 Word，在「插入 → 我的加载项 → 共享文件夹」中选中 **同砚题库**。
- **Word 网页版（Office 365）**：
  打开文档 → **插入 → 加载项 → 上传我的加载项** → 选择 `dist/word-manifest.xml`。

---

## WPS Office（WPS 文字）侧载指南

WPS 支持直接使用本地 HTTP 服务（无需配置自签名 HTTPS 证书）或在线静态地址加载 `dist/wps-addon/`。

### 1. 启动本地服务

```bash
npm run build --workspace=@inkmate/office-addin
npm run serve --workspace=@inkmate/office-addin
```

此时 WPS 加载项地址为：`http://127.0.0.1:38443/wps-addon/`。

### 2. 注册 `jsplugins.xml`

找到本机 WPS 的加载项配置目录并编辑/创建 `jsplugins.xml`：

- **Windows**：`%APPDATA%\kingsoft\wps\jsaddons\jsplugins.xml`
- **macOS**：`~/Library/Containers/com.kingsoft.wpsoffice.mac/Data/.kingsoft/wps/jsaddons/jsplugins.xml`
- **Linux**：`~/.local/share/Kingsoft/wps/jsaddons/jsplugins.xml`

将 `dist/wps-addon/jsplugins.xml` 中的节点写入 `<jsplugins>`：

```xml
<jsplugins>
  <jspluginonline
    name="inkmate-office-addin"
    type="wps"
    url="http://127.0.0.1:38443/wps-addon/"
    version="0.1.0"
    enable="enable"/>
</jsplugins>
```

> 若 WPS 提示未开启开发者/第三方 JS 插件模式，请按 WPS 官方文档在 `oem.ini` 的 `[Support]` 段落开启 `JsApiPlugin=true`。

### 3. 使用

重启 WPS 文字，顶部功能区将出现 **「同砚题库」** 选项卡，提供三个快捷入口：
- **同砚题库**：打开右侧共享侧边栏，搜题并插入原生可编辑公式。
- **选中题目入库**：直接打开「反向入库」页签，读取当前选区并解析入库。
- **连接设置**：配置 PAT、OAuth2 PKCE 或桌面端直连。

---

## 静态站点部署

构建产物 `dist/` 为纯静态文件，可直接部署至任意支持 HTTPS 的静态托管（Nginx / Cloudflare Pages / Vercel / 同砚自托管反向代理）：

1. 运行 `INKMATE_ADDIN_ORIGIN=https://你的域名 npm run build --workspace=@inkmate/office-addin`。
2. 将 `dist/` 托管至 `https://你的域名/`，确保以下路径可访问：
   - `https://你的域名/taskpane/index.html`（共享侧边栏）
   - `https://你的域名/wps-addon/`（WPS JS 加载项入口）
3. 分发 `dist/word-manifest.xml` 给 Word 用户，或将 `dist/wps-addon/jsplugins.xml` 指向 `https://你的域名/wps-addon/` 给 WPS 用户。

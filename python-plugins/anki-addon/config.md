# 同砚 Anki 同步插件配置说明

在 Anki 顶部菜单 **工具 → 同砚同步设置…** 中可通过图形界面修改以下全部选项，也可直接在此编辑 JSON 配置。

## 连接设置

- **`base_url`**：同砚站点地址，例如 `https://tiku.inkmate.cn`、你的自部署域名，或同砚桌面端本机地址（如 `http://127.0.0.1:3000`）。末尾无需加 `/`。
- **`token`**：个人访问令牌（`tku_` 开头）。请前往同砚网站 **个人中心 → 账号安全 → 个人访问令牌**，选择 **「Anki 同步插件」** 权限预设生成令牌并粘贴到此处。所需权限范围：`profile:read`、`spaces:read`、`questions:read`、`knowledge:read`、`practice:read`、`practice:write`。
- **`request_timeout_seconds`**：单次 HTTP 请求超时秒数（默认 `30`）。

## 同步范围与牌组

- **`deck_root`**：Anki 根牌组名称（默认 `同砚`）。同步后会自动生成子牌组：
  - `同砚::错题本`
  - `同砚::我的收藏`
  - `同砚::专题题单::<题单名>`
  - `同砚::知识卡片::<空间名>`
  - `同砚::英语生词本`
- **`sync_wrong`**：是否同步错题本（默认 `true`）。
- **`sync_favorites`**：是否同步我的收藏（默认 `true`）。
- **`sync_topic_lists`**：是否同步可见空间中的专题题单（默认 `true`）。
- **`sync_knowledge`**：是否同步可见空间中的知识卡片（默认 `true`）。
- **`sync_vocab`**：是否同步云端英语生词本，支持基于 `updated_since` 的增量同步与软删除墓碑（默认 `true`）。
- **`space_ids`**：限定只同步指定空间 ID 的专题题单与知识卡片（整数数组，如 `[1, 3]`）；留空 `[]` 表示同步当前令牌可见的全部空间。
- **`download_media`**：是否自动将题目和知识卡片中的配图下载到 Anki 本地 `collection.media`（默认 `true`）。已下载图片会自动按内容哈希缓存，不会重复下载。
- **`sync_on_startup`**：是否在打开 Anki 配置文件后自动触发一次后台同步（默认 `false`）。

## 英语生词本同步策略

- **`vocab_delete_mode`**：当你在同砚云端删除某个英语生词（产生 `deleted_at` 墓碑）时，Anki 本地的处理方式：
  - `"suspend"`（推荐，默认）：暂停对应卡片并追加 `inkmate::deleted` 标签，保留历史复习记录；若日后在云端重新收藏该词，会自动取消暂停并恢复复习。
  - `"tag_only"`：仅追加 `inkmate::deleted` 标签，不暂停卡片。
  - `"delete"`：直接从 Anki 中删除对应笔记。
- **`sync_mastered_back`**：是否将 Anki 中已学熟的生词自动回写为同砚云端「已掌握」（默认 `false`）。需要令牌包含 `practice:write` 权限。
- **`mastered_interval_days`**：触发「已掌握」回写的复习间隔阈值（天，默认 `21`）。当生词卡片的 Anki 复习间隔达到或超过该天数时，同步会自动通知同砚标记为 `mastered: true`。

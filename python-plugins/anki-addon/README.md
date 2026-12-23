# 同砚 Anki 同步插件（Inkmate Sync）

将同砚（Inkmate / `tiku`）中的 **错题本、我的收藏、专题题单、知识卡片与云端英语生词本** 增量同步到 Anki 记忆牌组，借助 Anki 的间隔重复（FSRS / SM-2）与多端云同步（AnkiWeb / AnkiDroid / AnkiMobile），用碎片时间长期巩固复习。

- **零第三方依赖**：纯 Python 3.10+ 标准库实现，可直接打包为 `.ankiaddon` 并上传至 AnkiWeb。
- **跨版本兼容**：同时兼容 Anki Qt6（23.10+ / 24+ / 25+）与 Anki Qt5（2.1.50+）。
- **幂等增量**：基于唯一标识 `InkmateUID`（`q:<id>`、`kc:<id>`、`vocab:<headword>`）精确匹配笔记，重复同步 0 重复建卡，且完整保留你在 Anki 中自定义的非 `inkmate::` 标签与复习进度。
- **纸面排版**：内置 3 套同砚纸面质感模板（浅色宣纸 + 夜间护眼模式），支持 MathJax 公式、同砚富文本（`~~波浪线~~`、`==着重号==`、`++下划线++`、带号挖空 `__1__`）、一材多题与一键跳回同砚原题。

---

## 同步牌组与笔记类型映射

| 同砚学习流 | Open API v1 端点 | Anki 牌组路径 | Note Type |
| --- | --- | --- | --- |
| 错题本 | `GET /api/open/v1/practice/favorites?include_questions=1` | `同砚::错题本` | `Inkmate Question` |
| 我的收藏 | `GET /api/open/v1/practice/favorites?include_questions=1` | `同砚::我的收藏` | `Inkmate Question` |
| 专题题单 | `GET /api/open/v1/topic-lists` & `/topic-lists/{id}` | `同砚::专题题单::<名称>` | `Inkmate Question` |
| 知识卡片 | `GET /api/open/v1/knowledge` & `/knowledge/{id}` | `同砚::知识卡片::<空间>` | `Inkmate Knowledge Card` |
| 云端英语生词本 | `GET / PUT /api/open/v1/practice/vocab` | `同砚::英语生词本` | `Inkmate Vocab` |

> 若同一道题同时出现在错题本、收藏或专题题单中，插件会自动归并为 **1 张笔记** 并合并全部 `inkmate::*` 标签与备注，不会重复建卡。

---

## 一、安装方式

### 方式 A：双击 `.ankiaddon` 安装包（推荐）

1. 从本仓库 Release 下载或本地运行打包脚本生成 `dist/inkmate-anki-addon.ankiaddon`：
   ```bash
   python3 scripts/package.py
   ```
2. 打开 Anki Desktop，双击 `inkmate-anki-addon.ankiaddon`（或在 Anki 中点击 **工具 → 插件 → 从文件安装…**）。
3. 重启 Anki Desktop。

### 方式 B：从 AnkiWeb 安装

发布到 AnkiWeb 后，在 Anki 中点击 **工具 → 插件 → 获取插件…**，输入插件代码并重启 Anki。

---

## 二、获取同砚个人访问令牌（PAT）

1. 登录你的同砚站点（官网或自部署版），前往 **个人中心 → 账号安全 → 个人访问令牌**。
2. 点击 **新建个人访问令牌**，在权限预设中直接选择 **「Anki 同步插件」**（包含以下权限范围）：
   - `profile:read`（校验账号连接）
   - `spaces:read`（读取空间名称与列表）
   - `questions:read`（读取题目与错题详情）
   - `knowledge:read`（读取知识卡片与分段）
   - `practice:read`（读取错题本、收藏、专题题单与英语生词本）
   - `practice:write`（可选，开启「掌握状态自动回写」时需要）
3. 复制生成的 `tku_...` 令牌。
4. 回到 Anki，打开 **工具 → 同砚同步设置…**：
   - 填写 **站点地址**（例如 `https://tiku.inkmate.cn`，若使用同砚桌面端也可点击 **「检测桌面端」** 一键填入）。
   - 粘贴 **个人令牌**，点击 **「测试连接」** 确认显示你的同砚用户名。
   - 按需勾选同步的学习流、生词本删词处理方式与掌握回写间隔，点击 **保存**。
5. 点击 **工具 → 同步同砚题库与生词本** 即可完成首次同步！

---

## 三、在手机端（AnkiDroid / AnkiMobile）复习

Anki 桌面端负责拉取同砚内容与配图，手机端通过官方 AnkiWeb 无缝衔接：

1. 在 Anki Desktop 中完成 **工具 → 同步同砚题库与生词本**。
2. 点击 Anki 主界面的 **同步** 按钮（快捷键 `Y`），将牌组、3 套同砚纸面卡面模板与 `collection.media` 中的配图上传到你的 AnkiWeb 账号。
3. 在 Android（AnkiDroid）或 iOS（AnkiMobile）上登录同一个 AnkiWeb 账号并同步：
   - 所有 MathJax 公式、同砚波浪线/着重号/下划线、题目插图与夜间模式会自动原生呈现；
   - 点击卡片底部的 **「在同砚中打开原题 ↗」** 可在手机浏览器直达原题页面；
   - 手机上复习英语生词并推进间隔后，下次在电脑端同步 AnkiWeb 再运行同砚同步，即可自动将达到阈值天数的生词回写为同砚云端 **「已掌握」**！

---

## 四、云端英语生词本增量同步说明

- **增量游标**：每次成功拉取后会在插件本地 `user_files/sync_state.json` 记录 `vocab_updated_since`（来自服务端 `server_time`），后续同步仅拉取变更与软删除条目。
- **删除墓碑（`deleted_at`）**：
  - `suspend`（默认）：暂停 Anki 卡片并打上 `inkmate::deleted` 标签，不丢失复习历史；若日后在同砚重新收藏同一词头，会自动取消暂停并恢复复习。
  - `tag_only`：仅追加 `inkmate::deleted` 标签。
  - `delete`：直接从 Anki 删除该笔记。
- **掌握状态回写**：开启 `sync_mastered_back` 后，当生词卡片在 Anki 中的复习间隔达到 `mastered_interval_days`（默认 `21` 天），插件自动调用 `PUT /api/open/v1/practice/vocab` 回写 `mastered: true`，并为本地笔记打上 `inkmate::mastered` 标签避免重复回写。

---

## 五、本地开发与测试

```bash
# 运行完整单元测试（含真实本地 HTTP Mock 与内存 Anki Collection）
python3 -m unittest discover -s python-plugins/anki-addon/tests -v

# 打包为 .ankiaddon 安装包
python3 python-plugins/anki-addon/scripts/package.py
```

# 同砚（Inkmate / tiku）富文本、LaTeX、一材多题与九科动态块语法规范

本参考手册对齐同砚（`tiku`）解析器与领域画像（Domain Profiles）单一真值实现，供 AI Agent 在调用 `inkmate_create_question` 与 `inkmate_upsert_knowledge_card` 时严格遵循。

---

## 一、数学、物理与化学公式语法

同砚使用 KaTeX（含 `mhchem` 扩展）渲染公式，导出 Word 时可自动转换为原生可编辑 OMML 公式。

| 场景 | 推荐写法 | 示例 |
| --- | --- | --- |
| 行内数学公式 | `$...$`（也兼容 `\(...\)`） | `已知函数 $f(x) = x^3 - 3x$，求 $f'(x)$。` |
| 独立展示公式 | `$$...$$`（也兼容 `\[...\]`） | `$$\int_0^1 x^2 \,\mathrm{d}x = \frac{1}{3}$$` |
| 化学式与方程式 | `$\ce{...}$` | `$\ce{2H2O2 ->[MnO2] 2H2O + O2 ^}$` |
| 物理量与单位 | `$\pu{...}$` | `加速度 $a = \pu{9.8 m/s^2}$，浓度 $\pu{0.1 mol/L}$` |
| 遗传/地理常用符号 | 直接使用 Unicode | `♀`、`♂`、`°`、`′`、`″`、`℃` |

### 防错提醒

1. **选项内公式必须单行**：`options` 数组中每项只写行内 `$...$`，不要在选项里换行或插入多行 `$$...$$`。
2. **人文社科与英语勿滥用 `$...$`**：普通中文词语、历史年份（如 `1949年`）、题号与英文货币金额（如 `$50`、`$12.50`）**不要**用 `$...$` 包裹。同砚分词器对孤立货币 `$50` 做了保护，但避免误加定界符仍是最佳实践。
3. **避免嵌套定界符**：不要在 `$...$` 内部再写 `$`，公式内文字请用 `\text{...}`。

---

## 二、跨学科正文富文本标记

以下标记均支持跨行自动折行，且可用于题干、解析、动态块与知识卡片正文（**不可在 `$...$` 公式内部使用**）：

| 样式 | 语法 | 常见用途 |
| --- | --- | --- |
| 加粗 | `**重点词**` | 设问关键词、结论强调 |
| 斜体 | `*术语或书名*` | 英语强调、拉丁学名 |
| 波浪线 | `~~波浪线句子~~` | 语文语段画波浪线句、英语画线句赏析 |
| 着重号（加点字） | `==着重词==` | 文言文加点实词/虚词、诗眼、关键时空词 |
| 下划线 | `++下划线句子++` | 语文病句/翻译画线句、英语长难句画线 |
| 材料引文块 | 行首 `> ` | 现代文/古诗文节选、历史史料、时政背景材料 |
| 列表 / 标题 / 表格 | 标准 Markdown + GFM 管道表 | 分条采分点、分段讨论表、分布列与实验数据表 |

**示例（语文文言文材料）：**

```markdown
> 既而大叔命西鄙、北鄙贰于己。公子吕曰：“++国不堪贰，君将若之何？++欲与大叔，臣请事之；若弗与，则请除之，无生民心。”公曰：“无庸，将自==及==。”
```

---

## 三、填空横线与带编号挖空

同砚分词器识别以下两类填空占位符（位于 `$...$` 外侧）：

| 类型 | 写法 | 说明 |
| --- | --- | --- |
| 普通无编号填空 | `____`（2 个及以上 `_`，或转义 `\_\_\_`） | 横线宽度按 `_` 数量渲染；常用于数学填空、古诗文默写 |
| 带题号挖空 | `__1__` ～ `__99__`（也兼容 `\_\_1\_\_`） | 渲染为带序号的作答横线；在组卷连号时支持动态题号偏移（如完形/语法填空 `41`～`55`） |
| 扩展三下划线兼容 | `___1___` | 部分题源或草稿会写作 `___1___`（`shouldRenderOptions` 可识别为含挖空题干）；**入库前推荐统一规范为 `__1__`**，以便分词器准确解析 `blankIndex` 实现组卷自动连号 |

**注意**：
- 若下划线两侧紧贴英文字母/数字（如变量名 `foo__1__bar`），不会被误判为挖空；英语完形中请在 `__1__` 两侧保留空格或标点（例如 `He decided to __1__ the offer.`）。

---

## 四、7 种题型原型（`type`）与业务题型名（`type_label`）

同砚底层结构原型收敛为 **7 种**，用于驱动渲染、组卷与判分；细分学科题型名放在 `type_label`（最多 40 字）：

| `type` | 默认中文名 | 典型 `type_label` 示例 |
| --- | --- | --- |
| `single` | 单选题 | `单选题`、`单项选择`、`阅读选择`、`完形子题` |
| `multiple` | 多选题 | `多选题`、`不定项选择` |
| `judge` | 判断题 | `判断题`、`是非辨析` |
| `blank` | 填空题 | `填空题`、`情境默写`、`语法填空`、`实验填空` |
| `proof` | 证明题 | `证明题`、`几何证明` |
| `calc` | 计算题 | `计算题`、`力学综合计算`、`化学计量计算` |
| `answer` | 解答题 | `解答题`、`现代文阅读`、`文言文阅读`、`完形填空`、`七选五`、`材料分析`、`工艺流程`、`遗传分析` |

### 顶层共享候选选项池

当题型为**七选五（A–G）**、**选词填空（A–K）**等“多题共用同一组候选选项”时：
- 将共享选项列表放在顶层 `options` 数组；
- 各空对应的小题放在 `sub_questions` 中（或题干带 `__1__` 挖空），同砚会自动在顶层渲染共享候选池。

---

## 五、一材多题（复合题）`sub_questions` 与 `numbering_mode`

一材多题采用**顶层材料 + `sub_questions` 数组**结构：

- 顶层 `stem`：存放背景材料、文章语篇、实验装置或公共已知条件。
- `sub_questions` 每项字段：
  - `type`：子题结构原型（如 `single` / `blank` / `answer`）
  - `type_label`（可选）：子题显示名
  - `number`（可选）：原卷子题号
  - `stem`：子题设问正文（完形填空单空可简写如 `第 1 空` 或保留上下文提示）
  - `options`（可选）：子题选项数组
  - `answer`（可选）：子题答案
  - `analysis`（可选）：子题解析
- `numbering_mode` 选择规范：
  - **`"grouped"`（按题分组）**：展示为 `(1)`、`(2)`、`(3)`。适用于数学/物理/化学生物解答大题、语文现代文/文言文/古诗鉴赏、英语阅读理解、政史地材料分析题。
  - **`"continuous"`（卷面连续编号）**：按整卷顺延编号（如 `41`、`42`、`43`…）。适用于**英语完形填空、七选五、语法填空**等题干含 `__1__` `__2__` 的连续挖空题。

---

## 六、九科（+ 通用）`extra_blocks` 动态块键名速查表

`extra_blocks` 是一个 `Record<string, string>` 对象，所有内置动态块键名及语义如下：

| 键名（Key） | 显示标签 | 位置 | 填写规范 |
| --- | --- | --- | --- |
| `approach` | 思路分析 | 解析前 | 2–4 句点明破题切入点、条件转化与模型识别，不堆砌完整演算细节 |
| `commentary` | 评注 | 解析后 | 通性通法归纳、易错警示、参数边界核查或拓展变式 |
| `scoring_rubric` | 采分点 | 解析前 | 按评分标准分条列出核心得分点、关键词与赋分依据 |
| `literary_translation` | 白话译文 | 解析前 | 古诗文直译/现代汉语译文，或英语文本参考译文 |
| `appreciation` | 作品赏析 / 材料解读 | 解析后 | 表现手法、主旨情感、史料背景或材料行文脉络解读 |
| `language_notes` | 词汇与长难句 | 解析后 | 高频词、熟词生义、固定搭配与长难句句法拆解 |

### 各学科领域画像默认启用的 `extra_blocks` 键

| 领域画像 Key | 学科名称 | 默认启用 `extra_blocks` 键 | 公式策略 |
| --- | --- | --- | --- |
| `math` | 数学 | `approach`, `commentary` | `strict_latex` |
| `chinese` | 语文 | `literary_translation`, `appreciation`, `scoring_rubric` | `explicit_only` |
| `english` | 英语 | `language_notes`, `literary_translation`, `scoring_rubric` | `explicit_only` |
| `physics` | 物理 | `approach`, `scoring_rubric`, `commentary` | `chem_physics` |
| `chemistry` | 化学 | `approach`, `scoring_rubric`, `commentary` | `chem_physics` |
| `biology` | 生物 | `approach`, `scoring_rubric`, `commentary` | `chem_physics` |
| `politics` | 思想政治 | `scoring_rubric`, `appreciation`, `commentary` | `explicit_only` |
| `history` | 历史 | `scoring_rubric`, `appreciation`, `literary_translation`, `commentary` | `explicit_only` |
| `geography` | 地理 | `scoring_rubric`, `approach`, `commentary` | `explicit_only` |
| `general_stem` | 数理通用 | `approach`, `commentary` | `strict_latex` |
| `general_humanities` | 人文社科通用 | `scoring_rubric`, `appreciation`, `commentary` | `explicit_only` |

---

## 七、知识卡片 `[[卡片标题]]` 双链与扩展块

1. **知识卡片双链**：在题干、解析、评注或知识卡片正文中写 `[[卡片标题]]`（例如 `参见 [[拉格朗日中值定理]] 与 [[洛必达法则]]`）。
   - 必须**同一行内闭合**（`[[` 与 `]]` 之间不可换行）；
   - 标题不可为空（`[[]]` 会按纯文本处理）；
   - 同砚会在阅读页自动将其渲染为可点击卡片徽章，并同步维护卡片关联图谱。
2. **图片标记**：`![图片说明](图片URL)`（可选属性如 `{align=center width=60%}`）。
3. **实验块指令**（独占一行）：`::chem-lab[锌与稀硫酸反应制取氢气]{exp=h2-from-zinc}` 或 `::physics-lab[平抛运动]{exp=projectile}`。

---

## 八、完整入库 JSON 示例

### 示例 1：数学多小问解答题（`grouped`）

```json
{
  "catalog_id": 10,
  "type": "answer",
  "type_label": "解答题",
  "numbering_mode": "grouped",
  "difficulty": 4,
  "source": "2025 模拟卷",
  "stem": "已知函数 $f(x) = \\ln x - ax$（$a \\in \\mathbb{R}$）。",
  "sub_questions": [
    {
      "type": "answer",
      "stem": "讨论 $f(x)$ 的单调性；",
      "answer": "当 $a \\le 0$ 时在 $(0, +\\infty)$ 单调递增；当 $a > 0$ 时在 $(0, \\frac{1}{a})$ 递增，在 $(\\frac{1}{a}, +\\infty)$ 递减。",
      "analysis": "定义域为 $(0, +\\infty)$，$f'(x) = \\frac{1 - ax}{x}$。分 $a \\le 0$ 与 $a > 0$ 讨论导数符号即可。"
    },
    {
      "type": "proof",
      "stem": "若 $f(x) \\le 0$ 恒成立，求 $a$ 的取值范围。",
      "answer": "$[\\frac{1}{e}, +\\infty)$",
      "analysis": "由第 (1) 问知 $a > 0$ 时最大值为 $f(\\frac{1}{a}) = -\\ln a - 1 \\le 0$，解得 $a \\ge \\frac{1}{e}$。"
    }
  ],
  "extra_blocks": {
    "approach": "先定定义域，再对含参导数分子按参数符号分类讨论；恒成立问题转化为最值问题。",
    "commentary": "务必先写定义域 $(0,+\\infty)$，切忌漏掉 $a \\le 0$ 情形；可结合 [[导数与单调性]] 复盘。"
  },
  "tags": ["分类讨论", "含参导数"],
  "knowledge": ["导数与单调性", "恒成立问题"]
}
```

### 示例 2：英语完形填空片段（`continuous` + 带编号挖空）

```json
{
  "catalog_id": 25,
  "type": "answer",
  "type_label": "完形填空",
  "numbering_mode": "continuous",
  "difficulty": 3,
  "stem": "> Last autumn, Clara decided to __1__ a community garden in her neighborhood. Though the budget was only $50, everyone pitched in.",
  "sub_questions": [
    {
      "type": "single",
      "stem": "第 1 空",
      "options": ["launch", "cancel", "ignore", "postpone"],
      "answer": "A",
      "analysis": "下文提到 everyone pitched in，语境为发起社区花园项目，故选 launch。"
    }
  ],
  "extra_blocks": {
    "language_notes": "- **pitch in**：齐心协力，出力帮忙\n- **launch a project**：发起/启动项目",
    "literary_translation": "去年秋天，克拉拉决定在社区里发起一个公共花园项目。尽管预算只有 50 美元，大家都踊跃参与。"
  },
  "tags": ["语篇衔接", "动词辨析"],
  "knowledge": ["语境词汇复现"]
}
```

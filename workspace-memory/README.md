# 工作区会话记忆（@local/dsh-workspace-memory）

把同一个工作区里所有顶层会话（Web、微信等 IM 渠道）的长期记忆汇总成 `MEMORY.md`，并从中精炼出一份很小的 `CORE.md` 自动注入到该工作区每一个会话的系统提示词中。这样换一个会话或从微信发消息时，代理也能看到之前做过什么、约定过什么，同时不会把整份记忆一直带在上下文里。

## 能力

- `workspace_memory` 工具（所有会话可用）：
  - `status`：查看记忆目录、`MEMORY.md` 状态与会话清单。
  - `collect`：扫描调用者所在工作区的全部顶层会话（排除 subagent / side / rewind），在每个会话当前的 model surface 上提取用户输入与助手文本结论，写成 `.dsh-memory/sessions/*.md`；同时生成全量 `_corpus.md` 与增量 `_delta.md`（只含自上次 `save` 后新增或有变化的会话），并写入 `index.json`。
  - `save(content, core)`：把调用者归纳好的完整 Markdown 写入 `.dsh-memory/MEMORY.md`（整体替换；`content` 省略则保留）；可选 `core` 写入自动注入的精简 `.dsh-memory/CORE.md`（建议 1000–2000 字）。写入 `content` 时会把本次各会话摘要的哈希记为已合并，后续 `_delta.md` 只显示新变化。
  - `search`：在 `MEMORY.md` 与会话摘要里做不区分大小写的子串检索。
  - `read_session`：读取指定会话的摘要。
  - 知识 wiki（Phase 1，llm-wiki-lite，无向量依赖）：
    - `wiki_search`：精确标识符 + BM25 检索实体/概念页面与 claims。
    - `wiki_open`：读取规范页面（`device:HKXJ5Y4J3W` 等）或 `index/log/overview/schema`。
    - `wiki_neighbors`：查一个实体的出链、入链与相关 claims。
    - `wiki_write(payload)`：写入/更新页面；自动生成 frontmatter、`index.md`、`graph.json`，追加 `log.md`。
    - `wiki_claim(payload)`：追加一条带证据、时间与状态的 claim；`supersedes` 会把旧 claim 标为 superseded。
    - `wiki_lint`：确定性检查坏链、孤立页、缺证据、重复 ID/别名、冲突 claim、缺失 subject 页、过期 observed claim。
- 系统提示词注入：任何会话只要工作目录与记忆所在工作区一致，下一轮模型请求就会带上 `CORE.md` 的内容（不超过 `promptMaxChars` 会截断）。只有不存在 `CORE.md` 时才回退注入 `MEMORY.md`。

## 组成

- `index.js`：Host 插件（工具注册、提示词 section、摘要生成与存储）。
- `cordis.patch.yml`：插入 id 为 `workspace-memory` 的插件行及默认配置。
- `locale/*.json`、`icon.svg`：插件列表里的标题、描述与图标。

## 数据与边界

- 数据目录：`<工作区>/.dsh-memory/`（`CORE.md`、`MEMORY.md`、`index.json`、`_corpus.md`、`_delta.md`、`sessions/`）。
- 知识 wiki：`<工作区>/.dsh-memory/wiki/`（`SCHEMA.md`、`index.md`、`log.md`、`overview.md`、`entities/<type>/*.md`、`concepts/*.md`、`claims.jsonl`、`graph.json`）。
- 摘要是**派生缓存**，会话日志仍是事实来源；摘要会截断并只保留用户输入与助手文本结论，工具调用细节只统计工具名和从写/改/补丁类工具推断出的文件路径。
- `collect` 只做确定性提取和截断，不做语义归纳；语义归纳交由调用它的代理完成，结果用 `save` 写回。
- 上下文开销设计：自动注入的只有 `CORE.md`（建议 1000–2000 字）；完整 `MEMORY.md` 与 `sessions/` 摘要只在检索或刷新时按需读取。`_delta.md` 让日常刷新只读变化会话而不是整个 corpus，且 `collect` 本身不调用任何模型。
- 硬上限：最多纳入 60 个会话、每个摘要 9000 字符、`CORE.md` 3500 字符、`MEMORY.md` 60000 字符、corpus 400000 字符；可在 `cordis.patch.yml` 的 config 里调整。
- 插件对所有会话开放工具，但读写的记忆始终由调用会话自己的工作目录决定，不会跨工作区读取。

## 使用

1. 在任何该工作区的会话里调用 `workspace_memory(action="collect")`。
2. 增量刷新只读返回的 `_delta.md`（全量重建才读 `_corpus.md`），在现有 `MEMORY.md` 基础上更新要点，并维护一份精简的 `CORE.md`。
3. 调用 `workspace_memory(action="save", content="完整 MEMORY.md", core="精简 CORE.md")`。
4. 之后的会话（含微信）会自动带上 `CORE.md`；需要细节时用 `search` / `read_session`。

## 知识 Wiki（llm-wiki-lite）

借鉴 Karpathy 的 LLM Wiki 模式分三层：原始会话/文件（权威、只读）、Wiki 页面与 claims（派生、可修订）、`SCHEMA.md`（本体与流程约定）。插件提供确定性工具与索引，代理由 `wiki_write` / `wiki_claim` 增量编译知识，`wiki_lint` 做确定性自检。

- 页面：`entities/<type>/<slug>.md`、`concepts/<slug>.md`；正文用 `[[规范ID]]` 互链。
- 断言：`claims.jsonl`，字段含 subject/predicate/object/status/confidence/valid_from/valid_to/as_of/evidence/notes/supersedes。
- 图：`graph.json` 由页面链接与 claims 确定性生成；Phase 1 只做链接邻接，不做向量检索。
- 检索：规范 ID/别名精确匹配 + BM25（ASCII 词 + 中文单字/二元组）混合打分；不引入额外依赖。
- 所有 wiki 内容仍是派生知识：涉及实时状态或写操作前必须用工具重新核实；lint 只做确定性检查，不判断语义真假。

## 验证

- 通过 `plugin_manager install_bundle` 安装后，`cordis_inspect` 的 `Tool.listTools` 应能看到 `workspace_memory`。
- 在当前会话调用 `status` / `collect` / `save` 后，下一步的会话投影里应出现 `workspace-memory` system section。

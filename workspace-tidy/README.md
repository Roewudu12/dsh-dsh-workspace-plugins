# 工作区自动收纳（@local/dsh-workspace-tidy）

每轮对话结束时，把**本轮在根目录新建**的脚本、报告等文件按规则移入 `归档/` 下按年月的分类目录，根目录不再越堆越满。默认只移动、不删除，每次移动都记日志，并可一键撤销最近一批。

## 工作方式

- 在每轮 `turn/start` 时对工作区根目录的文件清单拍快照；在 `agent/turn-stopping`（本轮即将结束、工具调用已全部结束）时对比当前根目录，只挑出**本轮新出现**的普通文件。
- 不处理：隐藏文件（`.` 开头）、目录、已存在的文件、子目录里的文件。
- 跳过：被保护名单命中的文件名；子代理 / 侧会话 / rewind 会话（`subagent`、`side`、`rewind`）；远程执行主机的会话；以及**本轮最终回复或投递类工具调用（present / return_file / send / deliver / publish）里提到文件名**的文件，避免把回复里的链接移断。
- 其余文件按扩展名与文件名匹配规则，移动到 `{archiveDir}/分类/{yyyyMM}/`；目标已有同名文件时自动改名为 `name-2.ext`、`name-3.ext`。
- 每轮最多处理 `maxFilesPerTurn` 个（默认 40），超出的留在根目录并在记录里标记 `over-limit`。

## 默认规则

| 匹配 | 目标 |
| --- | --- |
| `.sh .py .ps1 .bat .cmd .mjs .js .cjs .sql .log .json .txt .new .tmp` | `归档/脚本/YYYYMM/` |
| 文件名含「巡检报告」的 `.docx .doc .pdf .md .xlsx .xls .pptx .ppt .png .jpg .jpeg` | `归档/巡检报告/YYYYMM/` |
| 其余 `.docx .doc .pdf .md .xlsx .xls .pptx .ppt .csv .png .jpg .jpeg .webp .svg .zip .7z .tar .gz` | `归档/专题报告/YYYYMM/` |
| 其他扩展名（如 `.bin`、`.exe`） | 不动，记录为 `no-rule` |

## 配置（`cordis.patch.yml` 的 `config`）

```yaml
config:
  enabled: true            # 关掉后不记录、不移动、不注入提示
  archiveDir: 归档          # 归档根目录（工作区内的相对目录）
  monthSubdir: true        # 分类目录下再按 YYYYMM 分子目录
  dryRun: false            # true 时只写 .tidy-last.json 摘要，不真正移动、不写移动日志
  maxFilesPerTurn: 40
  noticeHours: 24          # 提示词里展示"上次收纳"摘要的有效小时数
  excludeOrigins: [subagent, side, rewind]
  # protect: ['package.json', 'README*', ...]   # 可选：覆盖默认保护名单
  # rules: [{ extensions: ['.sh'], target: '{archiveDir}/脚本/{yyyyMM}' }]  # 可选：覆盖默认规则
```

`{archiveDir}` 与 `{yyyyMM}` 是目标路径里可用的占位符；目标必须落在工作区内，含 `..` 的配置会被忽略。

## 工具 `workspace_tidy`

- `action="status"`：查看开关、归档目录、当前规则、最近一次收纳摘要（移动/跳过明细）与日志里最近的移动记录；`limit` 控制最近记录条数（默认 20，最大 100）。
- `action="undo"`：把最近一批尚未撤销的移动移回根目录原位；`batch_id` 可指定批次。根目录已有同名文件或归档文件已不存在时跳过并报告失败项。

## 数据与边界

- 移动日志：`<工作区>/<archiveDir>/.tidy-log.jsonl`，每行一条 `{at, batchId, type:'move'|'undo', sessionId, turn, name, from, to, bytes}`。
- 最近摘要：`<工作区>/<archiveDir>/.tidy-last.json`。
- 系统提示词会注入一小节「工作区整理（workspace-tidy）」，告知代理目录约定（临时脚本写 `.dsh-tmp/YYYYMM/`，交付文档直接写归档目录，根目录只留项目文件和需引用的交付物），并在 24 小时内附上最近一次收纳摘要。
- 插件加载时会给当前已存活的会话补拍一次快照，所以热安装后当前这一轮结束时就能生效；之后每轮由 `turn/start` 重新拍快照。
- 只处理本机工作目录；远程执行主机上的会话直接跳过。
- 不删除任何文件；不做跨会话并发锁（同一工作区同时跑的多个顶层会话各自对比快照，后移动的一方对已不存在的源文件静默跳过）。

## 组成

- `index.js`：Host 插件（快照、轮末收纳、日志、工具、提示词 section、规则与移动引擎）。
- `cordis.patch.yml`：插入 id 为 `workspace-tidy` 的插件行及默认配置。
- `locale/*.json`、`icon.svg`：插件列表标题、描述与图标。
- `test/selftest.mjs`：规则、移动、重名、日志、撤销、dry-run 的确定性自测。

## 验证

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& $env:DSH_NODE_EXECUTABLE '<仓库目录>\workspace-tidy\test\selftest.mjs'
```

安装后可在会话里调用 `workspace_tidy(action="status")` 查看；下一轮结束时 `归档/` 下会出现移动日志与摘要。

# DSH 工作区插件（workspace-memory + workspace-tidy）

两个 DSH Desktop Host 插件，纯 ESM JavaScript，无第三方运行依赖、无构建步骤。已在 Windows Desktop DSH 0.4.0-rc.1 上实测。

| 目录 | 包名 | 作用 | 主要工具 |
|---|---|---|---|
| `workspace-memory/` | `@local/dsh-workspace-memory` | 工作区跨会话共享记忆；`CORE.md` 自动注入，完整 `MEMORY.md` 与会话摘要按需检索；内置 llm-wiki-lite 知识层（实体/概念页、claims、互链、BM25+精确检索、邻接查询、lint） | `workspace_memory` |
| `workspace-tidy/` | `@local/dsh-workspace-tidy` | 每轮结束时把本轮在根目录新建、且未被回复/投递引用的匹配文件移入 `归档/` 分类目录；只移动不删除，可撤销 | `workspace_tidy` |

两个插件都不包含任何工作区记忆或业务数据；`.dsh-memory/`、`归档/` 属于每个工作区自身。

## 另一台电脑首次安装

推荐克隆仓库到固定目录（不要删，DSH 本地安装会以目录/链接方式引用）：

```powershell
git clone https://github.com/Roewudu12/dsh-dsh-workspace-plugins.git D:\dsh-plugins\dsh-workspace-plugins
```

然后在 DSH Desktop：**Plugins → Add plugin（本地目录）**，分别选择：

- `D:\dsh-plugins\dsh-workspace-plugins\workspace-memory`
- `D:\dsh-plugins\dsh-workspace-plugins\workspace-tidy`

或在有 `plugin_manager` 的 DSH 会话里让代理执行：

```text
plugin_manager(action="install_bundle", target="D:\\dsh-plugins\\dsh-workspace-plugins\\workspace-memory")
plugin_manager(action="install_bundle", target="D:\\dsh-plugins\\dsh-workspace-plugins\\workspace-tidy")
```

确认安装结果 `application: applied`，并在插件列表看到「工作区会话记忆」「工作区自动收纳」且已启用。若提示需要重启则重启 DSH。

> DSH 插件是 profile 级本地安装，**不会随 DSH 账号自动同步到其他电脑**；每台电脑安装一次。DSH 原生支持从 Git 地址安装 bundle；本仓库是包含两个子包的单仓库，直接 Git 安装时需要用 `#path:workspace-memory` / `#path:workspace-tidy` 子目录形式，或更简单地按上面克隆后选本地目录。

## 更新

### 手动更新

```powershell
git -C D:\dsh-plugins\dsh-workspace-plugins pull --ff-only
```

然后让 DSH 重新组合插件（任选其一）：

- 在 **Plugins** 页把两个插件各关闭再开启；
- 或在 DSH 会话里让代理执行：

```text
plugin_manager(action="set_plugin", target="include:workspace-memory", enabled=true)
plugin_manager(action="set_plugin", target="include:workspace-tidy", enabled=true)
```

（entryId 以该电脑 `plugin_manager(action="list_plugins")` 返回的为准；不同安装方式可能略有差异。）
- 或者直接重启 DSH。

### 自动拉取

`scripts\sync-plugins.ps1` 只做 `git pull --ff-only` 并报告是否有新 commit；它不会改本地文件，也不会删除文件。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-plugins\dsh-workspace-plugins\scripts\sync-plugins.ps1
```

可选：用计划任务定时拉取（每 30 分钟）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-plugins\dsh-workspace-plugins\scripts\register-pull-task.ps1
```

自动拉取后，DSH 仍需一次“重新组合”才会加载新代码。可以在另一台电脑的 DSH 里创建一个定时任务（例如每天执行一次），提示词如下：

```text
在 <克隆目录，如 D:\dsh-plugins\dsh-workspace-plugins> 执行 git pull --ff-only，并记录前后 git rev-parse HEAD。
如果有更新：依次调用 plugin_manager(action="set_plugin", target="include:workspace-memory", enabled=true) 和 target="include:workspace-tidy"，确认返回 application=applied；然后调用 workspace_memory(action="status") 与 workspace_tidy(action="status") 自检；最后简短报告新的 commit 和结果。
如果没有更新，只回复「插件无更新」。不要修改任何工作区业务文件。
```

说明：DSH 的插件更新提示（Versions 区域）只针对 npm registry 安装的 bundle；从 Git / 本地目录安装的 bundle 不会自动弹出版本更新，所以自动更新用上面的“git pull + 重新组合”流程。

## 校验

```powershell
node --check workspace-memory/index.js
node --check workspace-tidy/index.js
node workspace-memory/test/selftest.mjs
node workspace-tidy/test/selftest.mjs
```

## 记忆/数据迁移（可选）

- `workspace-memory` 的记忆与 wiki 在 `<工作区>/.dsh-memory/`（`CORE.md`、`MEMORY.md`、`wiki/`、`sessions/` 等）；仓库不含这些内容。若需要把本机记忆带到另一台电脑，请单独复制该目录，并检查其中的本机绝对路径与业务敏感信息。
- `workspace-tidy` 无需迁移数据；如需保留移动记录可复制 `<工作区>/归档/.tidy-log.jsonl`。

## 维护者：把本地仓库推到 GitHub

```powershell
cd D:\deepseek\robot\mili\plugins
git remote add origin https://github.com/Roewudu12/dsh-dsh-workspace-plugins.git
git push -u origin main
```

如果 GitHub 上还没有空仓库，先在 GitHub 新建一个空仓库（建议 Private，除非你确认要把插件代码公开），不要勾选自动生成 README。

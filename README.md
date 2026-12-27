# DSH 工作区插件（workspace-memory + workspace-tidy）

GitHub：<https://github.com/Roewudu12/dsh-dsh-workspace-plugins> · MIT License

这是一个 DSH bundle 仓库：**从 GitHub 地址安装一次，同时启用两个 Host 插件**。已公开，任何人均可安装。纯 ESM JavaScript，无第三方运行依赖、无构建步骤，已在 Windows Desktop DSH 0.4.0-rc.1 上实测。

| 插件行 | 源码目录 | 作用 | 主要工具 |
|---|---|---|---|
| 工作区会话记忆 | `workspace-memory/` | 工作区跨会话共享记忆；`CORE.md` 自动注入，完整 `MEMORY.md` 与会话摘要按需检索；内置 llm-wiki-lite 知识层（实体/概念页、claims、互链、BM25+精确检索、邻接查询、lint） | `workspace_memory` |
| 工作区自动收纳 | `workspace-tidy/` | 每轮结束时把本轮在根目录新建、且未被回复/投递引用的匹配文件移入 `归档/` 分类目录；只移动不删除，可撤销 | `workspace_tidy` |

两个插件都不包含任何工作区记忆或业务数据；`.dsh-memory/`、`归档/` 属于每个工作区自身。插件只在本机执行，不上传工作区数据，也不会在后台调用模型。

## 方式一：在 DSH 里直接粘贴 GitHub 地址（最快）

1. 打开 DSH Desktop → 侧栏 **Plugins → Add plugin**。
2. 在安装框里粘贴下面任一地址并确认安装：

   ```text
   https://github.com/Roewudu12/dsh-dsh-workspace-plugins
   ```

   或使用 Git 简写：

   ```text
   github:Roewudu12/dsh-dsh-workspace-plugins
   ```

3. 安装完成后，Bundles 列表会出现「DSH 工作区插件（记忆 + 收纳）」，并同时启用两个插件行：
   - **工作区会话记忆**
   - **工作区自动收纳**
4. 确认安装结果 `application: applied` 且插件行已启用；若提示需要重启则重启 DSH。
5. 验证：让代理调用 `workspace_memory(action="status")` 和 `workspace_tidy(action="status")`。

更新说明：DSH 的 Versions 自动更新提示只针对 npm registry 安装的 bundle；Git 安装的 bundle 不会自动弹出更新。仓库有新提交后，可在 Plugins 中移除该 bundle 再按相同地址重新 Add（工作区里的 `.dsh-memory/` 和 `归档/` 数据不会被移除），或改用下面的克隆安装方式做自动拉取。

## 方式二：克隆到本地目录安装（需要自动拉取/自动更新时）

```powershell
git clone https://github.com/Roewudu12/dsh-dsh-workspace-plugins.git D:\dsh-plugins\dsh-workspace-plugins
```

在 DSH Desktop：**Plugins → Add plugin** 选择**仓库根目录**：

```text
D:\dsh-plugins\dsh-workspace-plugins
```

或在有 `plugin_manager` 的 DSH 会话里让代理执行：

```text
plugin_manager(action="install_bundle", target="D:\\dsh-plugins\\dsh-workspace-plugins")
```

> 如果之前已分别安装过 `workspace-memory` 和 `workspace-tidy` 两个子目录，可以继续使用；要改用根目录 bundle，请先在 Plugins 里移除那两个，再按上面添加根目录，避免同一批插件行重复冲突。

### 手动更新

```powershell
git -C D:\dsh-plugins\dsh-workspace-plugins pull --ff-only
```

然后让 DSH 重新组合插件（任选其一）：

- 在 **Plugins** 页把「工作区会话记忆」「工作区自动收纳」两个插件各关闭再开启；
- 或在 DSH 会话里让代理执行：

```text
plugin_manager(action="set_plugin", target="include:workspace-memory", enabled=true)
plugin_manager(action="set_plugin", target="include:workspace-tidy", enabled=true)
```

（entryId 以该电脑 `plugin_manager(action="list_plugins")` 返回的为准。）
- 或者直接重启 DSH。

### 自动拉取

`scripts\sync-plugins.ps1` 只做 `git pull --ff-only` 并报告是否有新 commit；它不会改本地文件，也不会删除文件。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-plugins\dsh-workspace-plugins\scripts\sync-plugins.ps1
```

可选：注册 Windows 计划任务，每 30 分钟拉取一次：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File D:\dsh-plugins\dsh-workspace-plugins\scripts\register-pull-task.ps1
```

自动拉取后，DSH 仍需一次“重新组合”才会加载新代码。可以在另一台电脑的 DSH 里创建一个定时任务（例如每天执行一次），提示词如下：

```text
在 D:\dsh-plugins\dsh-workspace-plugins 执行 git pull --ff-only，并记录前后 git rev-parse HEAD。
如果有更新：依次调用 plugin_manager(action="set_plugin", target="include:workspace-memory", enabled=true) 和 target="include:workspace-tidy"，确认返回 application=applied；然后调用 workspace_memory(action="status") 与 workspace_tidy(action="status") 自检；最后简短报告新的 commit 和结果。
如果没有更新，只回复「插件无更新」。不要修改任何工作区业务文件。
```

## 校验

```powershell
node --check index.js
node --check workspace-memory/index.js
node --check workspace-tidy/index.js
node workspace-memory/test/selftest.mjs
node workspace-tidy/test/selftest.mjs
npm pack --dry-run
```

## 记忆/数据迁移（可选）

- `workspace-memory` 的记忆与 wiki 在 `<工作区>/.dsh-memory/`（`CORE.md`、`MEMORY.md`、`wiki/`、`sessions/` 等）；仓库不含这些内容。若需要把本机记忆带到另一台电脑，请单独复制该目录，并检查其中的本机绝对路径与业务敏感信息。
- `workspace-tidy` 无需迁移数据；如需保留移动记录可复制 `<工作区>/归档/.tidy-log.jsonl`。

## 目录结构

```text
package.json           根 bundle 清单（dsh.bundle.patch = ./cordis.patch.yml）
cordis.patch.yml       一次插入 workspace-memory + workspace-tidy 两行
index.js               根导出（占位，两个插件走子路径导出）
locale/、icon.svg       根 bundle 的标题、描述、图标
workspace-memory/      插件源码（index.js、清单、locale、图标、测试）
workspace-tidy/        插件源码（index.js、清单、locale、图标、测试）
scripts/               git 拉取与计划任务脚本
```

## 维护者：推送更新

```powershell
cd D:\deepseek\robot\mili\plugins
git add -A
git commit -m "描述本次修改"
git push origin main
```

仓库已公开；若以后不希望公开，可在 GitHub 仓库 Settings 中改为 Private。

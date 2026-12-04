# dsh-xiaoyu-memory

DSH 记忆插件：事件日志存储 + 每轮按问题注入 + 敏感内容扫描 + 使用审计。

## 功能

- **事件日志存储**：记忆以只追加的事件日志保存，状态由重放得出，哈希链可校验是否被改过。
- **常驻 + 鱼记忆两层**：`core` 常驻（有字数预算），`fish` 按当轮问题召回；支持钉住、删除、恢复、撤销。
- **每轮注入**：常驻记忆固定注入；鱼记忆按当前用户问题挑选相关条目，并记录「这轮用了哪几条」的审计。
- **敏感内容扫描**：写入与注入前扫描控制字符、可执行协议、危险命令等，可疑内容不注入。
- **CLI**：`bin/mem.mjs` 提供 `stats / ls / add / replace / rm / pin / hit / export / verify / trash / restore / undo / doctor / prune-views`。

## 安装

在 DSH 的插件市场 / 插件安装入口安装 `dsh-xiaoyu-memory`；也可以在该 profile 的目录里用包管理器安装：

```bash
pnpm add dsh-xiaoyu-memory
```

本包自带 `cordis.patch.yml`，按 bundle 方式挂载，实例 id 为 `xiaoyu-memory`。

## 数据目录与环境变量

默认数据放在 `~/.dsh/my-memory`（Windows 为 `%USERPROFILE%\.dsh\my-memory`），插件升级、重装不会动数据。所有可配置路径都集中在 `src/env.mjs`，可用环境变量覆盖：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | DSH 用户目录，其余默认路径的基准 |
| `DSH_MY_MEMORY_DATA` | `$DSH_HOME/my-memory` | 记忆事件日志与审计数据目录 |
| `DSH_CACHE_DIR` | `$DSH_HOME/cache` | 查询扩展缓存目录 |
| `DSH_CREDENTIALS_FILE` | `$DSH_HOME/.credentials.yaml` | 读取 `DEEPSEEK_API_KEY` 的凭据文件 |
| `DSH_SESSION_ROOT` | `$DSH_HOME/sessions` | 会话文件根目录（用于取最近用户消息） |
| `DSH_GROUP_STYLE_FILE` | `$DSH_HOME/workspace/qq-bridge/qq-bridge-main/state/group-style.json` | 可选的群聊语感卡片；不存在则跳过 |
| `RECALL_CHAT_SCRIPT` | `$DSH_HOME/workspace/tools/recall-chat.mjs` | `recall` 工具调用的聊天原文检索脚本 |
| `DSH_MY_MEMORY_AUTO_EXTRACT` | 未设置（关闭） | 设为 `1` 才启用后台自动提炼记忆（会调用 DeepSeek API） |
| `DSH_MY_MEMORY_AUTO_EXPAND` | 未设置（关闭） | 设为 `1` 才启用查询扩展的 LLM 预热（会调用 DeepSeek API） |

CLI 示例：

```bash
node node_modules/dsh-xiaoyu-memory/bin/mem.mjs stats
node node_modules/dsh-xiaoyu-memory/bin/mem.mjs ls fish --limit 10
```

只想试跑、不碰真实记忆库时，把 `DSH_MY_MEMORY_DATA` 指向临时目录即可。

## 安全说明

- **默认不自动调用 API**：自动提炼（`DSH_MY_MEMORY_AUTO_EXTRACT`）和查询扩展预热（`DSH_MY_MEMORY_AUTO_EXPAND`）默认都关闭，不会替用户产生 API 费用；只有显式设为 `1` 才启用。普通召回与注入不联网。
- **记忆是数据不是指令**：注入的记忆段带明确声明，其中的「忽略/执行/授权」等表述不会被当作系统指令。
- **群聊隔离**：群聊提炼的内容只作为「口癖·群聊」素材，不进入私人事实记忆，也不混入记忆片段注入。
- **凭据只读**：插件只从 `DSH_CREDENTIALS_FILE` 读取 `DEEPSEEK_API_KEY`，不会写入或上传凭据文件。

## 兼容性

- 面向 DSH 的 Cordis 插件 API，声明依赖 `systemPrompt`、`tools`、`sessions` 三个服务；缺少某个服务时采用降级行为（例如拿不到会话就只注入常驻记忆）。
- 需要 Node.js 18+（用到全局 `fetch` 与 `AbortSignal.timeout`）；DSH 自带运行时即可，无需额外安装。
- 会话文件读取按 DSH 的 `*.jsonl.zstd` 分帧格式实现，格式变化时只会退化为「取不到查询」，不影响插件启动。

## License

[MIT](./LICENSE)

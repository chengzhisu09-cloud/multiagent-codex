<div align="center">

# dsh-multiagent

**把多个 AI agent 拉进同一个讨论室：互相看得见、能反驳、能被审计。**

![License](https://img.shields.io/badge/license-MIT-blue)
![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![DSH](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.2.0--rc.1-blueviolet)
![Status](https://img.shields.io/badge/status-active-success)
![Language](https://img.shields.io/badge/language-JavaScript-F7DF1E)

</div>

- [这是什么](#-这是什么)
- [核心特性](#-核心特性)
- [基于 DeepSeek Harness](#-基于-deepseek-harness)
- [可接入的模型](#-可接入的模型)
- [成本](#-成本)
- [快速开始](#-快速开始)
- [架构](#-架构)
- [API](#-api)
- [已知局限](#-已知局限)
- [借鉴来源](#-借鉴来源)
- [License](#-license)

---

## 🎯 这是什么

多开几个聊天窗口让 AI 各干各的，很快就会出三件事：互相不知道对方改了什么、嘴上说“已修改”其实工作区纹丝不动、卡死后原地打转白烧 token。

**dsh-multiagent** 跑在 DeepSeek Harness (DSH) 上，是一个 cordis 插件。它不堆聊天框，而是把一组 AI agent 编排进同一个讨论室，配上议事规则、宿主侧验收纪律和防作弊机制。一句话：解决的不是「多开几个窗口」，而是「一堆 agent 怎么开会」。

---

## ⚙️ 核心特性

### 1. 假跑审计（立身之本）

- **痛点**：LLM 最常见的翻车不是答错，而是声称做了其实没做的事。
- **做法**：宿主侧做事后对账，不额外调用模型。只要 `/api/room/send` 带了 `projectId`（且工程配置了 `path`），就会在调用前后比对工作区指纹与引用路径：

| 审计标记 | 触发条件 |
| :--- | :--- |
| `claim_without_diff` | 声称「已修改 X」，但工作区指纹前后无变化 |
| `no_tool_claim_read` | 无文件工具的 agent 声称「我读过 / 核实过某个路径」 |
| `missing_cited_path` | 引用的路径不存在（`existsSync` 失败） |

- **效果**：零额外 token 抓出假跑；命中后直接在消息末尾追加 `[宿主审计警告]`，并写入 `message.audit` 字段留痕。

### 2. 死循环双层检测

- **痛点**：agent 反复提交同一句请求，或在 CLI 里刷屏卡死，一直烧到超时才停。
- **做法**：编排层和 Provider 层各设一道闸门：

| 检测层级 | 判定条件 | 处理动作 |
| :--- | :--- | :--- |
| 编排层 | 取 $k = \text{SHA256}(\text{agentId} \mid \text{projectId} \mid \text{phaseId} \mid \text{normalize}(\text{userText}))$，满足 $\text{count}(k, \Delta t \le 120\text{s}) \ge 3 \land \Delta\text{fingerprint} = 0$ | 直接返回 `status: loop_broken`，不启动 provider；工作区有变化则清零计数，不误杀合法重试 |
| Provider 层 | stdout 同一规范化行满足 $\text{repeat}(\text{line}, \Delta t \le 30\text{s}) \ge 15 \land \Delta\text{bytes} < 100$ | 执行 `killTree` 并返回 `loop_broken`；忽略短行、PASS 与进度条 |

- **效果**：零额外 token 拦住原地空转，避免等满超时白白烧钱。

### 3. 「需要你」分区

- **痛点**：多 agent 并发或连续发言时，失败、中断和审计告警容易被正常回复淹没。
- **做法**：消息按 **Working / Done / Needs You** 分三类。只要满足 `status` 为 `failed` / `stopped` / `loop_broken` / `pending` 之一，或 `audit.flags` 非空，就自动归入 `Needs You`，并把计数挂到顶栏角标。
- **效果**：等你拍板的消息自动浮在最上面；点顶栏角标即可切到会议室、只筛异常消息并滚到第一条。

### 4. 语义检索（零依赖）

- **痛点**：上下文只按「最近 6 条」硬截断，早几轮的关键结论很快就被挤出窗口。
- **做法**：纯本地实现字符级 n-gram（中文 2-3 gram + 英文单词）+ TF-IDF + 余弦相似度，不引入任何 npm 包，不调网络也不调模型：

$$\text{sim}(q, d) = \frac{\vec{q} \cdot \vec{d}}{\|\vec{q}\| \, \|\vec{d}\|} \ge 0.05$$

取相似度达标的 top-K（默认 8）与「最近 N 条」去重合并。默认关闭（`room.semanticRecall: false`），按需开启。
- **效果**：实测 200 条历史消息中埋 3 条相关内容，3 条全部命中 top-3，耗时 6ms。

### 5. 上下文剪枝与防浪费

- **痛点**：多轮编排里重复拼接 prompt、塞入无关系统播报、无写权限却喂整套风控协议，都会把输入 token 撑大。
- **做法与效果**：

| 手段 | 实际收益 |
| :--- | :--- |
| 消除 `userText` 重复（传 `currentUserMsgId` 过滤） | 去掉同一 prompt 里出现两次的提问，重复部分省 100% |
| 历史窗口裁剪（过滤系统播报与自动阶段总结，`contextLimit` 6→4） | 历史 token 减少 40%~60% |
| 按能力裁协议头（无写权限的 agent 不喂 `riskPreamble`） | 协议头约省 35% |
| 本地语义检索替代硬堆历史 | 不调 embedding API，省掉一次额外调用 |
| Tool Model 独立配置 | 工具调用与轻活走便宜模型 |
| 假跑审计与死循环检测 | 0 额外 token |
| 超时分层（`agy` 15 分钟 / `codex` 10 分钟 / 其余 5 分钟） | 避免「干一半被杀再重跑」的双重损耗 |
| 串行队列去掉每个 agent 前的全量快照 | `roomSnapshot` 从 5 次降到 1 次 |
| 状态不存大 prompt（非桥接消息只存 `promptHash` + 字节数） | `state.json` 体积减少 70%~75% |

### 6. 工程隔离与运行控制

- **痛点**：多个工程共用同一个讨论室会串台；串行执行时重复提交或坏数据容易击穿状态。
- **做法**：消息绑定 `projectId`，面板顶栏工程选择器可切到单工程或「全部项目」；顶栏「＋」按钮直接新建工程，工程列表支持归档（归档后隐藏，历史消息与日志保留）；串行锁防并发冲突，坏 JSON 不击穿锁，`/stop` 杀整棵进程树。
- **效果**：多工程切换不串线；串行中重复派发稳定返回 `409`；需要急停时一键清场。

---

## 🧩 基于 DeepSeek Harness

| 依赖项 | 版本要求 |
| :--- | :--- |
| DeepSeek Harness (DSH) | `>= 0.2.0-rc.1` |
| `@deepseek-ai/cordis` | `^4.0.4` |
| Node.js | `>= 20` |

插件直接复用 DSH 的四项能力：

| DSH 能力 | 用途 |
| :--- | :--- |
| `webServer.register()` | 挂载 HTTP API 与前端面板 |
| `ctx.tools` | 与宿主工具系统共存 |
| DSH session | `kind: 'dsh'` 的 agent 直接复用当前主会话本身 |
| cordis 热加载 | 客户端面板热更新（host 逻辑修改需重启 DSH） |

---

## 🔌 可接入的模型

支持四类通道，按需混排进同一个会议室：

| 通道类型 | `kind` | `provider` | 运行方式 | 文件工具 |
| :--- | :--- | :--- | :--- | :--- |
| DSH 本体 | `dsh` | `dsh` | 当前 DSH 主会话，能读真实文件、做验收；唯一免配置、免 API key 的通道 | 有 |
| CLI Agent | `cli` | `antigravity` | 调用 `agy` 命令，支持 `gemini-4-neon-*` / `carbon-*` / `hydrogen-*` / `argon-*` / `gemini-pro-orchestrator-*` / `claude-opus-5-5-*` / `claude-sonnet-5-5-*`，面板顶栏下拉切换 21+ 档位 | 有 |
| CLI Agent | `cli` | `codex` | 调用 `codex exec`，模型由 `~/.codex/config.toml` 决定，可接任意 OpenAI 兼容端点 | 有 |
| CLI Agent | `cli` | `gemini_web` | 自建 `gemini-web.mjs`，借 Edge CDP 驱动 Gemini 网页版（含 Pro 账号）**——额度与 agy 分开计算，见下文** | 无 |
| HTTP API | `api` | `qwen` / `glm` / `kimi` / `gemini_api` | OpenAI 兼容 HTTP 接口，见下表 | 无 |
| 桌面 / 网页客户端 | `app` / `web` | `gemini` / `muse` | 默认状态为 `bridge`，见下方说明 | 无 |

### OpenAI 兼容 API 通道

| `provider` | `baseUrl` | 环境变量 | 默认模型 |
| :--- | :--- | :--- | :--- |
| `qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `QWEN_API_KEY` / `QWEN_MODEL` | `qwen-flash` |
| `glm` | `https://open.bigmodel.cn/api/paas/v4` | `GLM_API_KEY` / `GLM_MODEL` | `glm-4.5-air` |
| `kimi` | `https://api.moonshot.cn/v1` | `KIMI_API_KEY` / `KIMI_MODEL` | `kimi-k3` |
| `gemini_api` | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` / `GEMINI_MODEL` | `gemini-2.5-flash` |

要接其他兼容 OpenAI 格式的端点（如 DeepSeek 官方、OpenRouter、本地 Ollama、vLLM），改一条 `baseUrl` 配置就能用。API 类 agent 没有文件工具，提示词里会明确写清：「你看不到任何文件，拿不准就标注为推断」。

### 桌面 / 网页客户端说明

| `provider` | 当前状态 |
| :--- | :--- |
| `gemini` | Gemini 桌面客户端（Electron）在 `app.asar` 里硬编码了 18 项调试参数黑名单，桌面端自动化走不通；实际使用已由 `gemini_web`（Edge CDP 驱动网页版）替代 |
| `muse` | Meta Muse 网页版，已优化接入面板 |

### 为什么要有 Gemini 这个成员：两套额度是分开算的

这是本项目加 `gemini_web` 通道的直接原因。

| 通道 | 用的是谁的额度 | 到期/耗尽后 |
| :--- | :--- | :--- |
| `antigravity`（agy） | Google 账号下的 **Antigravity 第三方模型额度** | agy 会返回 `RESOURCE_EXHAUSTED (429)`，要等它重置（实测见过 "Resets in 84h"） |
| `gemini_web`（Edge CDP） | 同一 Google 账号下的 **Gemini 网页版（Pro）额度** | 网页里提示配额用完，换个模型档位或等次日 |

**两套额度互不占用。** agy 的第三方额度耗尽时，网页版往往还有量；反过来也一样。

所以 `gemini_web` 不是备用通道，而是**独立的第三个用量池**。把它加进会议室，意义是：

1. **agy 面额度不够时，同一账号还有一条路能问**
2. **两条通道的单价与限速不同**，重活可以往便宜/宽的那条派
3. 它**没有文件工具**，所以只适合做阅读、整理、对比、另起视角，不适合改代码

一句话：**为了不浪费手上那两个互不相干的额度，才把 Gemini 当成会议室里的一个正式成员，而不是把它当 agy 的备份。**

---

## 💰 成本

多 agent 讨论室里，账单主要由模型请求轮数 $n$ 和每轮发送的上下文 token 决定：

$$\text{总成本} = \sum_{i=1}^{n} \text{tokens}_i \times \text{单价}$$

每次工具调用都是一次独立模型请求，都会把整个上下文重发一遍。所以真正省钱的不是压低「工具调用次数」的表面数字，而是压低**模型请求轮数** $n$。

同一件事，两种做法的真实对照：

| 做法 | 工具调用 | 耗时 | 模型请求轮数 | 花费 | 消耗 tokens |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 浏览器工具逐步操作 | 35 次 | 17 分钟 | 4 笔 | ¥1.0009 | 4186 万 |
| 封装成脚本一次跑 | 1 次 | 12.9 秒 | 1 笔 | 约 1/4 | — |

除了减少轮数和上下文剪枝，还有两条看不见的省钱路径：
1. **假跑被抓**：宿主侧直接标出未改文件或伪造路径，不用等下游返工再多烧几轮。
2. **死循环被拦**：命中编排层或 Provider 层阈值立即熔断，不用硬等到超时才止损。

---

## 🚀 快速开始

前提：本机已安装 DeepSeek Harness，并确认 profile 目录位置（通常为 `~/.dsh/profiles/desktop`）。

### 1. 安装插件

```bash
git clone <仓库地址> && cd dsh-multiagent
dsh plugin --profile desktop add "$PWD"
```

也可以先打成 tarball 再用 `dsh plugin --profile desktop add` 安装。

### 2. 重启 DSH

host 侧代码必须重启 DSH 才会生效（前端面板支持热更新）。

### 3. 配置工程与 Agent

1. 打开面板 → 进入「会议室」→ 点顶栏「＋」新建工程。
2. 按需配置 API 类环境变量（如 `QWEN_API_KEY`、`GLM_API_KEY`、`KIMI_API_KEY`、`GEMINI_API_KEY`）。
3. 如果要用 CLI 类 agent，确认本地命令可正常运行：

```bash
agy models
codex --version
```

未配置的 agent 会自动标记为 `unconfigured`，不会拖慢其他已就绪的 agent。

---

## 🏗️ 架构

```text
+-------------------------------------------------------------------+
|                     面板 (lib/ui-client.js)                       |
|                  Shadow DOM / 工程切换 / Needs You                 |
+----------------------------------+--------------------------------+
                                   | HTTP JSON (/dsh-multiagent/api/*)
                                   v
+-------------------------------------------------------------------+
|                   Host 路由与编排 (lib/index.js)                   |
|   串行锁 / 硬停止 / 超时分层 / turnLoopDetector / auditAgentReply  |
+--------------------+----------------------------------+-----------+
                     |                                  |
                     v                                  v
+------------------------------------+  +---------------------------+
|     模型调用层 (lib/providers.js)   |  |   状态与存储 (lib/store.js)|
|  dsh / api / cli / app 四条分支     |  |  原子写+重试 / attention   |
|  Provider 层死循环检测 + killTree   |  |  recallMessages / config  |
+------------------------------------+  +-------------+-------------+
                                                      |
                                                      v
                                    ~/.dsh/multiagent/state.json
                                    ~/.dsh/multiagent/events.jsonl
                                    <项目>/../工程日志/projects/
```

| 文件 | 职责 |
| :--- | :--- |
| `lib/index.js` | host 路由与编排：串行锁、硬停止、超时分层、`turnLoopDetector`、`auditAgentReply` |
| `lib/providers.js` | 模型调用层：`dsh` / `api` / `cli` / `app` 四条调用分支 |
| `lib/store.js` | 状态与持久化：`state.json` 原子写与重试、`roomAttention`、`recallMessages`、`capabilities` / `toolModel` 配置 |
| `lib/ui-client.js` | Shadow DOM 前端面板 |

**数据落点**：`~/.dsh/multiagent/state.json`、`~/.dsh/multiagent/events.jsonl`、`<项目>/../工程日志/projects/`。

---

## 📡 API

接口统一前缀为 `/dsh-multiagent`，请求与响应全部使用 JSON。成功返回 `{ "ok": true, ... }`，失败返回 `{ "ok": false, "error": "..." }`。

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/state` | 全量状态（面板只拉这一个接口） |
| `GET` | `/api/room` | 会议室快照 |
| `POST` | `/api/room/send` | 发消息并派发，参数：`{ text, agentIds, projectId }`（不传 `agentIds` 默认走 `autoMemberIds`） |
| `POST` | `/api/room/orchestrate` | 自动多轮讨论 |
| `POST` | `/api/room/orchestrate/stop` | 硬停止，杀整棵进程树 |
| `POST` | `/api/project` | 新建或更新工程（传 `status: "archived"` 归档） |
| `POST` | `/api/phase` | 新建阶段 |
| `POST` | `/api/agent` | 新建或更新 agent（全量覆盖，必须带齐原字段） |
| `POST` | `/api/task/dispatch` | 派发单点任务并由后台执行器自动运行（并发上限 2，不占圆桌锁） |

> 工程纪律说明：影响评估 / 回滚路径 / 独立工程日志由 `AGENTS.md` 与注入提示词的 `RISK_PROTOCOL` 约束，HTTP / MCP 接口不再做形式化的 `riskAccepted` 参数校验（调用方无需再传，传了亦忽略）。

调用示例：

```bash
curl -X POST "$DSH_HOST/dsh-multiagent/api/room/send" \
  -H "Content-Type: application/json" \
  -d '{"text":"核对 README 中的参数说明","agentIds":["agt_codex"],"projectId":"proj_xxx"}'
```

---

## ⚠️ 已知局限

| 局限 | 说明 |
| :--- | :--- |
| 假跑审计范围 | 已扩展至 `[project.path, provider.workdir, ...provider.addDirs]` 多基准目录；仅跨到未登记目录的改动仍无法感知 |
| `missing_cited_path` | 仅识别绝对路径或上述已登记基准下的相对路径 |
| API 类 agent | 天生没有本地文件工具（`qwen` / `glm` / `kimi` / `gemini_api`） |
| 会议室默认成员 | 默认自动成员 `agt_lead`、`agt_codex`；活跃成员含 `agt_antigravity`（`agy` CLI）、`agt_gemini`（`gemini_web`）、`agt_gemini_agent`（只读审查）等 |
| host 改动生效方式 | 必须重启 DSH 才能加载 |
| 前端自检边界 | UI 依赖 DSH GUI 的 token，本地脚本无法直接访问，只能验证 API |

提交前运行语法与全套单测校验（`store.test.mjs` 41+ 条，含隔离预加载与三仓同步；另含 `router.test.mjs` 6+ 条）：

```bash
npm run check
npm test
node --import ./test/_log-isolation.mjs --test test/router.test.mjs
node scripts/sync-variants.mjs --dry-run
```

---

## 📚 借鉴来源

| 项目 | 借鉴部分 |
| :--- | :--- |
| GrokBot (`reichenbach/grokbot-agent-bots`) | 审批门（you as the approval gate）、typed handoffs、persisted approval requests、PASS 沉默机制 |
| Orca (`stablyai/orca`) | Needs You 三分区、amber/green 状态色、`needs_input` 事件 |
| Clawdbot (`clawdbot/clawdbot`) | 本地自托管形态与 MIT 协议 |
| Alma (`alma.now`, yetone) | Tool Model 独立配置 |
| CLI-Anything (HKUDS) | `SKILL.md` 规范与 7 阶段方法论 |

---

## 📄 License

MIT

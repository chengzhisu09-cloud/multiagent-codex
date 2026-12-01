<div align="center">

# multiagent-codex

**Codex 坐首席的多 Agent 作战会议室：多个 agent 在同一张桌上讨论、互相反驳、被宿主审计。**

![License](https://img.shields.io/badge/license-MIT-blue)
![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![Host](https://img.shields.io/badge/host-Codex-black)
![Agents](https://img.shields.io/badge/agents-5%2B-orange)
![Language](https://img.shields.io/badge/language-JavaScript-F7DF1E)

</div>

---

## 这是什么

多开几个终端让 AI 各干各的，很快会出三件事：互相不知道对方改了什么、嘴上说"已修改"其实工作区纹丝不动、卡死后原地打转白烧 token。

这个项目把一组 agent 编排进同一个讨论室，配上议事规则、宿主侧验收纪律和防作弊机制。

**这个版本默认由 Codex 主持。** 它拆任务、验收、合并结论；成员依次发言，主持位可以随时切换，切换时成员位环形轮转。

---

## 谁主持

房间有两个字段决定座次：

| 字段 | 作用 |
|---|---|
| `hostAgentId` | 当前主持 |
| `memberAgentIds` | 成员顺序，第一个是主持位 |

**这个版本的默认值**：`hostAgentId = agt_codex`。

### 换人主持

顶栏有一个主持下拉，或者在 API 上：

```bash
curl -X POST http://127.0.0.1:<port>/multiagent-codex/api/room/host \
  -H 'content-type: application/json' \
  -d '{"agentId":"agt_codex"}'
```

**成员位是环形轮转的，不是两两交换**：

```
初始       [A, B, C, D]        A 主持
切到 C     [C, D, A, B]        从 C 开始绕一圈，相对顺序不变
切回 A     [A, B, C, D]        完全还原
```

`isHost`（谁坐主持位）和 `isDsh` 是两个独立维度 —— **主持是谁，就走谁自己的 provider**：

| 主持 | 走哪条通道 |
|---|---|
| Codex | Codex CLI（`codex exec`），模型由 `~/.codex/config.toml` 决定，可接任意 OpenAI 兼容端点 |
| 其他 CLI 成员 | 各自 CLI |

---

## 可接入的成员

默认成员：`agt_antigravity`（agy）、`agt_qwen`、`agt_glm`、`agt_kimi`

也可以加 API 类通道（全部 OpenAI 兼容）：

| provider | baseUrl | 环境变量 | 默认模型 |
|---|---|---|---|
| qwen | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `QWEN_API_KEY` | qwen-flash |
| glm | `https://open.bigmodel.cn/api/paas/v4` | `GLM_API_KEY` | glm-4.5-air |
| kimi | `https://api.moonshot.cn/v1` | `KIMI_API_KEY` | kimi-k3 |
| gemini_api | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` | gemini-2.5-flash |

想接别的厂商（DeepSeek 官方 / OpenRouter / 本地 Ollama / vLLM），只要 `baseUrl` 兼容，改一条配置就行。

API 类 agent **没有文件工具**，提示词里会明确写「你看不到任何文件，拿不准就标注为推断」，而不是让它编。

---

## 核心特性

### 假跑审计

**痛点**：LLM 最常见的翻车不是答错，是声称做了其实没做的事。

**做法**：宿主侧事后对账，不额外调模型。三个标记：

| 标记 | 触发条件 |
| :--- | :--- |
| `claim_without_diff` | 声称「已修改 X」，但工作区指纹前后无变化 |
| `no_tool_claim_read` | 无文件工具的 agent 声称「我读过 / 核实过某个路径」 |
| `missing_cited_path` | 引用的路径不存在（`existsSync` 失败） |

**效果**：零额外 token 抓出假跑；命中后消息末尾追加 `[宿主审计警告]`，并写入 `message.audit` 留痕。

### 死循环双层检测

**痛点**：agent 反复提交同一句请求，或在 CLI 里刷屏卡死，一直烧到超时才停。

| 检测层级 | 判定条件 |
| :--- | :--- |
| 编排层 | $k = \text{SHA256}(\text{agentId} \mid \text{projectId} \mid \text{phaseId} \mid \text{normalize}(\text{userText}))$，满足 $\text{count}(k, \Delta t \le 120\text{s}) \ge 3 \land \Delta\text{fingerprint} = 0$ |
| Provider 层 | stdout 同一规范化行 $\text{repeat}(\text{line}, \Delta t \le 30\text{s}) \ge 15 \land \Delta\text{bytes} < 100$ |

编排层命中直接返回 `loop_broken` 不启动 provider；工作区有变化则清零计数，不误杀合法重试。
Provider 层执行 `killTree`，忽略短行、PASS 与进度条。

### 「需要你」分区

**痛点**：多 agent 并发时，失败和审计告警容易被正常回复淹没。

消息分 **Working / Done / Needs You**：`status` 为 `failed` / `stopped` / `loop_broken` / `pending` 之一，或 `audit.flags` 非空，就进 Needs You，计数挂到顶栏角标。点角标只筛异常消息。

### 语义检索（零依赖）

**痛点**：上下文只按「最近 6 条」硬截断，早几轮的关键结论很快被挤出窗口。

纯本地实现，不引入任何 npm 包：

$$\text{sim}(q, d) = \frac{\vec{q} \cdot \vec{d}}{\|\vec{q}\| \, \|\vec{d}\|} \ge 0.05$$

字符级 n-gram（中文 2-3 gram + 英文单词）+ TF-IDF + 余弦相似度，取 top-K 与「最近 N 条」去重合并。默认关闭（`room.semanticRecall: false`）。

### 剪枝

**痛点**：每轮每个 agent 都要重发一遍历史，agent 数 × 轮数 × 上下文长度 = 真正在付的钱。

| 优化 | 省多少 |
|---|---|
| 消除重复提问（`userText` 原来在同一 prompt 出现两次） | 100% |
| 历史窗口收紧（过滤系统播报 + `contextLimit` 6→4） | -40~60% |
| 按能力裁协议头（无写权限跳过 riskPreamble） | -35% |
| 假跑审计与死循环检测 | 0 额外 token |
| 状态不存大 prompt | `state.json` -70~75% |

---

## 成本

$$\text{总成本} = \sum_{i=1}^{n} \text{tokens}_i \times \text{单价}$$

**省的不是「工具调用次数」，是「模型请求轮数」** —— 每次工具调用都是一次独立模型请求，都会重发整个上下文。

同件事两种做法实测：

| 做法 | 工具调用 | 耗时 | 模型请求 | 花费 |
|---|---|---|---|---|
| 浏览器工具逐步操作 | 35 次 | 17 分钟 | 4 笔 | ¥1.0009 / 4186 万 tokens |
| 封装成脚本一次跑 | 1 次 | 12.9 秒 | 1 笔 | 约 1/4 |

---

## 快速开始

### 1. 装依赖

```bash
git clone <this-repo>
cd multiagent-codex
npm install        # 无第三方依赖，仅确认 node 可用
```

### 2. 确认主持可用

```bash
codex --version
```

### 3. 起服务

```bash
node lib/index.js
```

默认监听 127.0.0.1，端口见启动输出。

### 4. 配成员

打开面板 → 会议室 → 顶栏「＋」新建工程。
API 类成员需要设环境变量（`QWEN_API_KEY` 等）；CLI 类确认命令在 PATH 里。

没配的 agent 状态是 `unconfigured`，不会拖慢其他人。

---

## 架构

| 文件 | 职责 |
| :--- | :--- |
| `lib/index.js` | HTTP 路由 + 编排（串行锁 / 硬停止 / 超时分层 / 循环检测 / 审计挂载） |
| `lib/providers.js` | 模型调用层（`kind: api` / `cli` / `app` 三条分支） |
| `lib/store.js` | 状态与持久化（原子写、`roomAttention`、`recallMessages`、`setRoomHost`） |
| `lib/ui-client.js` | 面板（Shadow DOM） |

数据落点：`~/.multiagent/state.json`、`events.jsonl`。

---

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 全量状态（面板只调这个） |
| GET | `/api/room` | 会议室快照 |
| POST | `/api/room/send` | 发消息并派发（`{text, agentIds, projectId, riskAccepted}`） |
| POST | `/api/room/host` | **换主持 + 成员轮转**（`{agentId}`） |
| POST | `/api/room/orchestrate` | 自动多轮讨论 |
| POST | `/api/room/orchestrate/stop` | 硬停止（杀整棵进程树） |
| POST | `/api/project` | 新建/更新工程（`status:'archived'` 归档） |
| POST | `/api/phase` | 新建阶段 |
| POST | `/api/agent` | 新建/更新 agent（全量覆盖） |
| POST | `/api/task/dispatch` | 派任务（需 `riskAccepted: true`） |

返回约定：`{ ok: boolean, ... }`。

---

## 已知局限

- 假跑审计只覆盖 `project.path` 那一个目录，跨目录改动看不到
- `missing_cited_path` 只认绝对路径
- API 类 agent 天生没有文件工具
- `buildLeadPrompt()` 的文案仍以「lead」口吻书写，主持换成具体成员时不会自称各自名称
- `autoMemberIds` 不随换主持同步，自动讨论前可能要手动勾选

---

## 借鉴来源

- [GrokBot](https://github.com/reichenbach/grokbot-agent-bots) — 审批门（approval gate）、typed handoffs、persisted approvals、PASS 沉默
- [Orca](https://github.com/stablyai/orca) — Needs You 三分区、`needs_input` 事件
- [Clawdbot](https://github.com/clawdbot/clawdbot) — 本地自托管
- [Alma](https://alma.now) — Tool Model 独立配置
- [CLI-Anything](https://github.com/HKUDS/CLI-Anything) — SKILL.md 规范

---

## License

[MIT](./LICENSE)

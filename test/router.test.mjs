import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routeTask, ROUTER_KEYWORDS, ROUTE_TABLE } from '../lib/router.js';
import { createStore } from '../lib/store.js';

// MARK:win-ebusy-retry — Windows 上子进程退出后句柄释放有延迟，直接 rm 会 EBUSY。
// 带指数退避重试；全部失败也不让测试变红（临时目录清理不是断言内容）。
async function rmRetry(p, attempts = 6) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try { await rm(p, { recursive: true, force: true }); return true; }
    catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 100 * (i + 1))); }
  }
  console.warn('[router.test] 临时目录清理失败（不影响断言）: ' + String(lastErr && lastErr.message || lastErr).slice(0, 120));
  return false;
}

const NO_TOOL_API_AGENTS = new Set(['agt_qwen', 'agt_glm', 'agt_kimi', 'agt_gemini', 'agt_muse']);
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// 固化自 ~/.dsh/multiagent/state.json rooms[0].messages 的 84 轮历史样本（独立离线可重放，不依赖线上 state 变化）。
export const FROZEN_84_ROUNDS = [
  {
    "round": 1,
    "id": "msg_8ee40a35",
    "project": {
      "id": "prj_yiyao",
      "name": "忆遥",
      "path": "C:\\Users\\风动伶人歌\\Documents\\deepseek-harness\\default-workspace"
    },
    "actual": [
      "agt_lead",
      "agt_codex",
      "agt_gemini",
      "agt_antigravity",
      "agt_muse"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "收尾本工程，转交dsh进入日常维护状态，不再推进或者扩展，算力绝大多数调至新桥工程"
  },
  {
    "round": 2,
    "id": "msg_4206dfb0",
    "project": {
      "id": "prj_yiyao",
      "name": "忆遥",
      "path": "C:\\Users\\风动伶人歌\\Documents\\deepseek-harness\\default-workspace"
    },
    "actual": [
      "agt_codex"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "??? OK,?????????"
  },
  {
    "round": 3,
    "id": "msg_cbe331db",
    "project": {
      "id": "prj_yiyao",
      "name": "忆遥",
      "path": "C:\\Users\\风动伶人歌\\Documents\\deepseek-harness\\default-workspace"
    },
    "actual": [
      "agt_lead",
      "agt_codex",
      "agt_gemini",
      "agt_antigravity",
      "agt_muse"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "收尾本工程，转交dsh进入日常维护状态，不再推进或者扩展，算力绝大多数调至新桥工程"
  },
  {
    "round": 4,
    "id": "msg_4da1ef73",
    "project": null,
    "actual": [
      "agt_qwen"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回一句：说出你的模型名，确认链路通。不要展开。"
  },
  {
    "round": 5,
    "id": "msg_2041289f",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_lead",
      "agt_antigravity",
      "agt_qwen",
      "agt_glm",
      "agt_kimi",
      "agt_codex"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "对新桥（忆遥 QQ 桥，project prj_xinqiao）现有工程做一次回顾。只回答四点，结论先行，总长 400 字以内：\n1. 这套系统现在由哪几层构成，每层一句话说清负责什么。\n2. 最脆弱的三处，按风险排序，各一句。\n3. 未来两周最该做的一件事，具体到文件和动作。\n4. 你认为最被低估的风险。\n不要复述背景，不要贴代码，直接给判断。"
  },
  {
    "round": 6,
    "id": "msg_376e7065",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_lead",
      "agt_qwen",
      "agt_glm",
      "agt_kimi"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "对新桥（忆遥 QQ 桥，project prj_xinqiao）现有工程做一次回顾。只回答四点，结论先行，总长 400 字以内：\n1. 这套系统现在由哪几层构成，每层一句话说清负责什么。\n2. 最脆弱的三处，按风险排序，各一句。\n3. 未来两周最该做的一件事，具体到文件和动作。\n4. 你认为最被低估的风险。\n你有 projctx 工具，可以 list_dir / read_file / grep_project 核实事实；先核实再判断，不要凭印象编造。"
  },
  {
    "round": 7,
    "id": "msg_3b7e2b8f",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_lead",
      "agt_antigravity",
      "agt_qwen",
      "agt_glm",
      "agt_kimi"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "对新桥（忆遥 QQ 桥，project prj_xinqiao）现有工程做一次回顾。只回答四点，结论先行，总长 400 字以内：\n1. 这套系统现在由哪几层构成，每层一句话说清负责什么。\n2. 最脆弱的三处，按风险排序，各一句。\n3. 未来两周最该做的一件事，具体到文件和动作。\n4. 你认为最被低估的风险。\n有 projctx 工具的就先 list_dir / read_file / grep_project 核实再判断；没有工具的必须标注为推断，不要假装核实过。"
  },
  {
    "round": 8,
    "id": "msg_3fbba06d",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_lead",
      "agt_qwen",
      "agt_glm",
      "agt_kimi"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "对这个项目做一次工程回顾。只回答四点，结论先行，总长 300 字以内：\n1. 这个项目现在是什么、边界在哪（一句话，说清它不做什么）。\n2. 最脆弱的三处，按风险排序。\n3. 两周内最该做的一件事。\n4. 最被低估的风险。\n有工具的先去读项目根目录再回答；没工具的标注为推断。"
  },
  {
    "round": 9,
    "id": "msg_d8ff9e20",
    "project": null,
    "actual": [
      "agt_muse"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【UI 重构任务 · 给 Muse】\n\n把 dsh-multiagent 的作战会议室面板改成崩坏3舰桥风格。\n\n一、风格\n- 背景 #05070F 深空 + 40px 极淡青蓝网格（rgba(77,216,232,0.06)）\n- 主色 #4DD8E8 青蓝（数据/激活态）；强调 #E8B84D 金（关键结论/待确认）；警告 #FF5A5A\n- 卡片斜切角 12-16px 用 clip-path，不要圆角；1px 边框 rgba(77,216,232,0.35) + 柔和发光\n- 数字/ID 用等宽字体；小标题大写 + letter-spacing 0.12em\n- 动效克制：状态灯呼吸 2s，扫描线 opacity 0.03，禁止花哨渐变和粒子\n\n二、必须隐藏（用户原话：不用给我看的信息就隐藏）\n直接删：原始 prompt 折叠块、provider 内部字段（kind/status/workdir/timeoutMs/maxTokens）、内部 ID（msg_/run_/prp_）、路径全文、毫秒时间戳、JSON、错误堆栈、六项协议全文\n折叠：失败消息的完整 error（只留 8 字以内原因）、提案 why/impact/rollback、阶段描述\n降权：模型档（右下角小字如 [Carbon Med]）、统计数字（角落小字）、待确认数（金色圆点）\n\n三、布局\n顶栏 48px：▮ 作战会议室 + ● 6 在线 + 项目名下拉（只显示名字，不显示路径）\n左栏 200px：成员圆点列表（不显示 provider kind）+ 底部金色待确认数字\n主区：消息卡片，左侧竖线按 agent 分色（lead 青蓝/antigravity 金/qwen 蓝紫/glm 紫/kimi 绿青/codex 橙），右下角小字模型档，@点名高亮成金色胶囊且去掉 agt_ 前缀\n底栏：深色输入框（青蓝聚焦边框）+ 青蓝实心召集按钮；六项风险协议复选框收起进设置\n\n四、硬约束\n改 lib/ui-client.js（46000+ 字节单文件客户端），保留所有现有 API 调用与事件绑定，只改渲染层与样式。\n任何交互（选模型/点消息）绝不可触发全量 render()，必须走 renderRoomLive() 增量路径，否则输入框内容和焦点会被冲掉。\n\n五、交付\n给出改动后的文件或 diff，并说明哪些地方故意没改、为什么。\n\n完整任务书（含色值表、CSS 片段、验收标准）在 D:\\work-0\\muse-面板UI任务书-20261124.md，可以连同本消息一起交给 Muse。"
  },
  {
    "round": 10,
    "id": "msg_4fa07c57",
    "project": null,
    "actual": [
      "agt_codex"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "用 500 字左右说明：这套作战室架构现在最该改的三处，每处给出具体文件与动作。可以互相反驳。"
  },
  {
    "round": 11,
    "id": "msg_145b32ac",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_lead",
      "agt_codex"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "检验当前作战能力和隐蔽程度"
  },
  {
    "round": 12,
    "id": "msg_9bf6729e",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_codex"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 P1：作战基线】\n输入：用户要求「检验当前作战能力和隐蔽程度」。\n你的产出：能力矩阵 3 项可复现证据 + 隐蔽面 3 项负向证据，每项标明来源。\n验收：每项都要有命令输出或文件路径，不能只有判断。\n下一手：lead 整理简报报用户审批。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 13,
    "id": "msg_12b54be1",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 P1 续：能力矩阵】\n前情：codex 已交付隐蔽面 3 条负向证据（合格），但它的执行通道在 DSH 下不可用（orchestrator_helper setup exit 1），能力矩阵未产出。你接手这一半。\n你的产出：3 项可复现的能力证据，针对 D:\\work-0\\final0017 这个工程。\n验收：每项都要有文件路径或命令输出，不能只有判断。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 14,
    "id": "msg_24632bc4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 P1 续：可用性矩阵】\n前情：上一位已交付「信息暴露面」3 条证据，格式合规；但他那条执行通道在 DSH 下起不来，可用性矩阵没产出。你接手这一半。\n工作对象：D:\\work-0\\final0017 这个工程目录。\n你的产出：3 项可复现的工程可用性证据（例如：目录结构是否完整、入口文件是否可读、依赖清单是否存在、配置项是否齐全）。\n验收：每项都要给出文件路径或命令输出，不能只有判断。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 15,
    "id": "msg_88aab1ea",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "检验当前工程可用性和信息暴露程度"
  },
  {
    "round": 16,
    "id": "msg_1962d3ae",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_codex"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "【阶段 流程验证（可删）】\n输入：见阶段契约\n你的产出：一句确认\n验收：出现「收到」两字\n注意：已知这些写死路径已失效 → scripts\\migrate-logs.mjs\n只回两个字：收到\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 17,
    "id": "msg_9146f36b",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 动效与美术二轮（4N）】\n输入：见阶段契约\n你的产出：ui-client.js 的动效与美术改进\n验收：语法0、无 filter 动画、有 will-change 与 reduced-motion 兜底、api 调用数不变\n【阶段：动效与美术二轮】\n用户原话：面板看着太单调，过渡动画卡顿，加点呼吸灯效，依旧是崩三美术风格。\n\nlead 已做的技术体检（照这个改）：\n1. 卡顿主因：呼吸与悬停用了 filter: drop-shadow()，这个属性每次变化都触发重绘，GPU 不友好。改成 opacity 与 box-shadow 的组合，只对 opacity/transform 做动画。\n2. 没有 will-change，动画元素没做图层提升。给长期呼吸的元素加 will-change: opacity, box-shadow。\n3. 缺 prefers-reduced-motion 兜底，系统开了减弱动效时应该停掉呼吸。\n\n美术方向（崩三老 UI）：明亮深蓝紫底 + 青蓝辉光描边 + 橙金强调，圆润厚重不棱角。\n这次要解决的单调感：\n- 面板与卡片加内描边光带（1px 亮线 + 内侧微光），有玻璃厚度\n- 消息卡片左侧色条加渐变，不是纯色\n- 顶部状态栏加一条缓慢流动的扫光（transform 位移，不是 filter）\n- 在线成员六边形加呼吸外环，离线不加\n- 主按钮加待机呼吸 + 悬停时辉光扩散\n- 面板出现用 4 段缓动（不是 linear）\n\n硬约束：只改 const css 与必要 DOM；不动 api()、事件绑定、state；保留全部 MARK 注释；不引入 filter 做动画；node --check 必须 0。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 18,
    "id": "msg_6ade4542",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "目标文件（绝对路径，就在这个目录下）：D:\\work-0\\dsh-multiagent\\lib\\ui-client.js\n这是 DSH 的多 Agent 会议室插件的客户端层，一个 102 KB 的单文件模块，里面有一个 `const css = \\`...\\`` 模板字符串装着全部样式。\n注意：它不属于会议室的任何项目（会议室绑的是别的项目），直接按上面这个绝对路径改就行。\n\n用户原话：面板看着太单调，过渡动画卡顿，加点呼吸灯效，依旧是崩三美术风格。\n\nlead 的技术体检（照这个改，数据是真的）：\n- filter: drop-shadow() 出现 25 次，呼吸与悬停都在用它，这是卡顿主因（每次变化触发重绘，GPU 不友好）\n- will-change 出现 0 次，长期动画的元素没做图层提升\n- prefers-reduced-motion 出现 0 次，系统开减弱动效时没有兜底\n- @keyframes 只有 5 个，animation 用在 10 处\n\n要做的：\n1. 把动画属性从 filter 换成 opacity / box-shadow / transform，只对这些做 transition\n2. 长期呼吸的元素加 will-change\n3. 加 @media (prefers-reduced-motion: reduce) 停掉呼吸\n4. 解单调：面板与卡片加内描边光带（1px 亮线 + 内侧微光）、消息卡片左侧色条改渐变、顶部状态栏加缓慢流动的扫光（用 transform 位移）、在线成员六边形加呼吸外环、主按钮待机呼吸 + 悬停辉光扩散\n5. 崩三老 UI 方向：明亮深蓝紫底 + 青蓝辉光描边 + 橙金强调，圆润厚重\n\n硬约束：只改 const css 与必要 DOM；不动 api()、事件绑定、state；保留全部 MARK 注释；不要用 filter 做动画；node --check 必须 0。"
  },
  {
    "round": 19,
    "id": "msg_a82f5236",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 代码 Review 与结构剪枝】\n工作对象（绝对路径，以此为准）：D:\\work-0\\dsh-multiagent\\lib\n输入：见阶段契约\n你的产出：四维度审查报告，按严重度排序，每条带文件与行号\n验收：每条都能指到具体代码位置；区分必须修/建议修/可以不修\n【代码 Review 与结构剪枝 · 只读】\n\n审查对象（绝对路径）：D:\\work-0\\dsh-multiagent\\lib\\\n四个文件：\n  index.js      35.5 KB   host 路由 + 协同编排（一轮 send 的完整流程）\n  providers.js  17.2 KB   模型调用层（dsh / api / cli / agy 四种通道 + prompt 构建）\n  store.js      41.4 KB   状态与持久化（mutate 队列、内存缓存、迁移逻辑）\n  ui-client.js  110  KB   客户端渲染（Shadow DOM + 模板字符串里的全部 CSS）\n\n从四个维度审，每条结论都要指到文件与行号，不要泛泛而谈：\n1. 工作流式：一轮协同从 send 到渲染的完整链路，有没有多余跳转、可合并的步骤、重复的状态读取\n2. 结构代码：四个文件职责是否清晰，有没有同一件事在多处实现（比如 agent 查找、provider 解析、消息清理）\n3. 逻辑纪律：错误处理是否吞异常、状态是否可能不一致、mutate 队列和内存缓存有没有竞态、迁移代码是否会覆盖用户设置\n4. 任务机制：任务创建/派发/状态流转有无漏洞，失败后是否能恢复\n\n已知历史坑（不用重新发现，但请判断是否真的修对了，以及是否还有同类问题）：\n  a. roomSnapshot 曾不返回 projects，导致 /api/room 的 projects 恒为 undefined\n  b. upsertAgent 曾完全不处理 providerId，导致新建 agent 无法路由到模型\n  c. ensureExtras 曾有强制迁移，每次启动覆盖用户设的成员表\n  d. 5 秒轮询重建 innerHTML，导致 details 展开状态丢失（已加 openIdx 恢复）\n  e. /api/room 返回 prompt 字段占 76% 体积（已用 slimMsg 剥掉）\n  f. 消息里的 Markdown 星号裸露（已加 mdLite）\n\n约束：**只读审查，不要改任何文件**。给结论时按严重度排序，区分「必须修」「建议修」「可以不修」。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 20,
    "id": "msg_2f42c526",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【阶段 P0 修复完成，请复审】\n\n目标文件：D:\\work-0\\dsh-multiagent\\lib\\store.js\n\n刚按你上轮 review 的 P0-2 做了三处修改，请**只读复审**，判断改得对不对、有没有引入新问题：\n\n① **mutate 加 Promise 串行队列**（MARK:mutate-serial）\n   let writeChain = Promise.resolve();\n   function mutate(fn, kind, payload) {\n     const run = writeChain.then(async () => { const s = await load(); const out = await fn(s); s.updatedAt = now(); await save(); await event(...); return out; });\n     writeChain = run.then(() => {}, () => {});\n     return run;\n   }\n   注意：mutate 从 async function 改成了普通 function（返回 Promise）。\n\n② **save 用唯一临时文件**（MARK:save-unique-tmp）：pid + 时间戳 + 随机串，失败 unlink 自己的 tmp。\n\n③ **load 坏文件保护**（MARK:load-safe）：catch 里先 copyFile 成 .broken-<时间戳> 留证，再 readdir 找 .bak-*/.broken-* 里能 JSON.parse 的恢复，都没有才 defaultState。\n\n实测结果：并发 30 次写 30/30 成功 0 丢失 116ms；坏文件能从 .bak 恢复 5 条历史；单测 8/8；语法 0。\n\n请判断：\n1. 这三处改法有没有未显式声明缺陷（比如 mutate 改非 async 后调用方有没有 await 的、writeChain 会不会无限增长、load 的 readdir 在 base 不存在时会不会炸）\n2. 还有没有其它地方直接调 save() 适配了队列\n3. 下一步该修哪几条（从上轮的 P1 里挑最值得先做的 2-3 条，并说明理由）"
  },
  {
    "round": 21,
    "id": "msg_ab544a7c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【P1 修复完成，请复审】\n目标：D:\\work-0\\dsh-multiagent\\lib\\ 下的 index.js、providers.js、ui-client.js\n\n按你上轮建议的优先级修了三条，请**只读复审**：\n\n① **编排超时**（index.js 的 withTimeout / per-agent-timeout / orchestrate 默认值）\n   - withTimeout 兜底从 60000 改 180000，并用 .finally 清掉定时器\n   - started.push 里加了 provider，等待时用 Number(x.provider?.timeoutMs) || timeoutMs || 180000，再 +30000 缓冲\n   - orchestrate 路由默认值 Number(body.timeoutMs) || 300000\n   - ui-client 的 autoDiscuss 去掉了写死的 timeoutMs: 60000\n\n② **serial 锁与总结**（index.js）\n   - 加模块级 let serialBusy = false\n   - 重入时返回 409，正常路径 finally 里复位\n   - 队列跑完后重新取 snapshot，按 summaryEveryMessages 阈值触发 summarizeRoom\n\n③ **reg 缓存**（providers.js）\n   - 原来 6 次 execFileSync reg query 改成 1 次读全 HKCU\\Environment + 进程级 5 分钟 TTL 缓存（regCache 模块级变量）\n   - 实测 242ms → 50ms\n\n请判断：\n1. 这三处改法有没有引入新问题（比如 serialBusy 在异常路径会不会卡住不复位、regCache 缓存导致新加的 key 延迟生效是否可接受）\n2. 我的 withTimeout 缓冲策略（provider.timeoutMs + 30000）合不合理，会不会和 providers.js 内部的定时器形成双超时打架\n3. 下一步 P2 该先做哪几条"
  },
  {
    "round": 22,
    "id": "msg_bd211e71",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【P1 收口完成，请复审】\n目标：D:\\work-0\\dsh-multiagent\\lib\\ 下 index.js / providers.js / dsh-lead.js\n\n按你上轮 P1 复审的建议做了 6 处修改：\n① 超时倒挂：orchestrate 路由不再补默认 300000（改回 Number(body.timeoutMs) || 0）；在 orchestrateRoom 的 for 循环里算 const own = Number(timeoutMs) || Number(provider?.timeoutMs) || 180000 并透传给 startAgentTurn；外层 withTimeout 用 (agent.id === agt_lead ? own*2 : own) + 30000\n② serialBusy 检查提前到 send 路由入口（L353），并与 activeOrch 互斥；用户消息入库在 L365\n③ /stop 现在两种模式都能停：if (!activeOrch && !serialBusy) 返回 409，否则置 stopRequested\n④ serial 循环每轮前检查 stopRequested；st.promise 套 withTimeout(own + 30000)\n⑤ regCache 只在 execFileSync 成功时写，且加了 timeout: 3000\n⑥ dsh-lead 的 withTimeout 改成每次调用自带 timer，finally 里 clearTimeout\n\n（我自己又引入并自查出一个 bug：/stop 里写了不存在的 store.setRun，已删。）\n\n请判断：\n1. 这 6 处改对没有，尤其 own 的算法与 startAgentTurn 内部的 lead 分支是否一致\n2. 剩下的 P2 里，哪几条最值得现在做（只要能立刻改善体验的）\n3. 有没有你觉得该做但我一直漏掉的"
  },
  {
    "round": 23,
    "id": "msg_f6c02da7",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【P2 首批完成，请复审】\n目标：D:\\work-0\\dsh-multiagent\\lib\\ 下 dsh-lead.js / providers.js / index.js\n\n按你上轮指出的 3 个隐患 + 建议的 1 条体验项做了：\n① dsh-lead 切项目：新增 let workspaceCwd，ensureSession 里 if (workspaceId && workspaceCwd && workspaceCwd !== want) 就 archive 旧 session + 清 workspaceId/sessionId 再重建；三处 reset 同步清 workspaceCwd\n② 子进程树：新增 function killTree(child)，win32 下用 spawn(taskkill, [/pid, pid, /t, /f]) 杀整棵树，超时处由 try { child.kill() } 改为 killTree(child)\n③ 硬停止：新增 const ACTIVE_CHILDREN = new Set() 与 export function killAllActive()，runProvider 里 child 建好后 ACTIVE_CHILDREN.add、finish 时 delete；index.js 的 /stop 调 killAllActive() 并返回 killed 数\n④ 僵尸消息：启动时把 room.orch 标 interrupted 的同时，把消息里 status running/pending 的收口成 failed 并附「进程重启，这一轮已中断」\n⑤ runApiProvider 返回值补 model 字段\n\n验证：五文件 node --check 全 0、单测 8/8、**四个模块真实 import 全成功**（这轮靠它抓到 ACTIVE_CHILDREN 用了两次却从未声明）。\n\n请判断：\n1. 这五处有没有引入新问题（尤其 workspaceCwd 的比较时机、ACTIVE_CHILDREN 会不会泄漏 child 引用、启动时批量 updateRoomMessage 会不会在 mutate 队列上排队太久）\n2. 现在 P0/P1/P2 首批都做完了，你还有没有觉得必须做但我一直没做的\n3. 建议我在收尾前跑哪些真实验收"
  },
  {
    "round": 24,
    "id": "msg_707d0d0c",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：收到"
  },
  {
    "round": 25,
    "id": "msg_ff8bc9a9",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "并发试探B"
  },
  {
    "round": 26,
    "id": "msg_67dbf5b2",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "锁还在吗"
  },
  {
    "round": 27,
    "id": "msg_02b7ed7c",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "第二轮验证：只回两个字 收到"
  },
  {
    "round": 28,
    "id": "msg_2842870c",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：收到"
  },
  {
    "round": 29,
    "id": "msg_beede9d3",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "第二轮：只回两个字 收到"
  },
  {
    "round": 30,
    "id": "msg_0e37fa40",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：收到"
  },
  {
    "round": 31,
    "id": "msg_4945acc0",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "第二轮：收到"
  },
  {
    "round": 32,
    "id": "msg_4f47f89f",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：在的"
  },
  {
    "round": 33,
    "id": "msg_38194321",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【评估任务 · 只读，不要改任何文件】\n\n背景文档（请先读）：D:/work-0/wrench/out/cli-anything-assessment.md\n\n背景：会议室里的 agt_gemini 现在是 kind='app'，appPath 指向\nC:/Users/风动伶人歌/AppData/Local/Google/Gemini/app-1.21.1/Gemini.exe，\nstatus='bridge'，也就是【必须人工去客户端问，再把答案贴回来】。\n用户希望它能自动化。我查了一轮，结论写在背景文档里，现在要你复核。\n\n已确认的事实（不用重新查）：\n1. 本机 gemini CLI v0.70.0 已装且已登录 jdxc17500@gmail.com（有 oauth_creds.json），\n   但实测调用直接失败：This client is no longer supported for Gemini Code Assist for\n   individuals. To continue using Gemini, please migrate to the Antigravity suite.\n2. Gemini 桌面版确认是 Electron（有 resources/app.asar + chrome_100_percent.pak\n   + electron_wer.dll），版本 app-1.21.1。\n3. 用 Gemini.exe --remote-debugging-port=9222 启动，进程数为 0、9222 不监听；\n   用 GeminiAppLauncher.exe 也一样（launcher 起来一下就退）。\n4. 本机 agy（Antigravity CLI）已经在用，agt_antigravity 覆盖 gemini-4-neon/carbon\n   /hydrogen 多个档位。\n\n请回答四个问题，每个都给可执行结论，不要泛泛而谈：\n\nQ1. Gemini 桌面客户端（Electron）为什么带 --remote-debugging-port 起不来？\n    请给出 2-3 个最可能的原因与对应的验证命令（例如单实例锁、launcher 吞参数、\n    需要先登录、asar 里做了参数过滤、或者这个包本身是个壳需要联网拉内容）。\n\nQ2. agt_gemini 该怎么处理？三选一：A 删掉 / B 降级为扳手不进会议室 / C 打通它。\n    给出你的选择和理由。注意会议室现在四个成员里只有它是必须人工介入的，\n    每次召集都要人搬一次，这个成本一直在付。\n\nQ3. Google 把个人 Gemini CLI 迁到 Antigravity 之后，\n    「Gemini 网页/桌面客户端的免费额度」是否还独立于 Antigravity 的额度？\n    如果不独立，那 C 方案的努力就没有回报，这一点决定了要不要投入。\n    请说明你的依据来源与可信度。\n\nQ4. CLI-Anything（HKUDS，7 阶段把软件变成 CLI）的 browser harness\n    适不适合驱动这类 Electron 客户端？有没有比它更轻的路子\n    （比如 CDP 直连、Windows UIAutomation、或者干脆用 Playwright 连 Electron）？\n\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 34,
    "id": "msg_eabad924",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【结构性代码审查 · 只读，不要改文件】\n\n审查目标：D:/work-0/wrench/gemini-web.mjs（8.6 KB，零依赖 Node 脚本）\n\n背景：这是绕过「Gemini 桌面客户端封调试口 / gemini CLI 停服 / API key 要海外卡」\n三条死路后的第四条通道——用 Edge 的 CDP 驱动 Gemini 网页版。\n配套环境：一个带 --remote-debugging-port=9333、--user-data-dir=D:/work-0/edge-gemini-profile\n的 Edge 实例常驻；用户在那个 profile 里原生登录过一次（App-Bound Encryption 不会拦）。\n实测已跑通：--check 0.2s 返回已登录；提问 12.9s 拿回回答，退出码 0。\n\n请重点审这几块，每条给可执行结论：\n\nQ1. CDP 客户端实现（cdpSession）：\n    WebSocket 生命周期、pending map 的清理、超时后是否会泄漏未决 Promise、\n    ws.onerror 后 pending 里的 Promise 会不会永远挂着。\n\nQ2. 轮询等回答（第 5 步 while 循环）：\n    用「文本 3 秒不变 + 不在生成中」判断完成，这套启发式有多少误判风险？\n    （比如回答很短、或模型先吐一段再停顿、或带代码块流式输出）\n    有没有更可靠的信号可以替代或补充？\n\nQ3. 输入与发送：\n    填 contenteditable 用 execCommand('insertText') + InputEvent、\n    发送用 Input.dispatchMouseEvent 两次（mousePressed/mouseReleased）。\n    这两处在 Gemini 改版后最容易断，有没有更稳的写法或降级策略？\n\nQ4. 错误处理与退出码：\n    0成功/1连接失败/2未登录/3超时/4页面报错。这个划分合不合理？\n    有没有该覆盖但没覆盖的失败模式（比如 Edge 崩了、页面跳到登录页、CDP 返回异常）？\n\nQ5. 结构性建议：\n    这个脚本后面会被会议室当 agt_gemini 的后端反复调用，\n    你建议怎么改结构才能长期维护（超时分层？重试？并发安全？浏览器实例生命周期？）\n\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 35,
    "id": "msg_50beb2d3",
    "project": null,
    "actual": [
      "agt_lead",
      "agt_antigravity",
      "agt_gemini"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【交流机制测试 · 一个简单但可验证的问题】\n\n问题：D:\\work-0\\dsh-multiagent\\lib\\store.js 这个文件的**第一行**是什么？\n\n严格要求：\n1. 只回答那一行代码本身，不要解释、不要加引号、不要加代码块\n2. 如果你没有文件读取工具、看不到这个文件，就原样只输出四个字：无法读取\n3. 不要猜、不要编、不要根据文件名或经验推测\n4. 回答完另起一行写：[DONE]\n\n这是协作连通性测试。我会拿真实文件内容和你给的逐字对照，编的会露馅。"
  },
  {
    "round": 36,
    "id": "msg_30263c63",
    "project": null,
    "actual": [
      "agt_lead",
      "agt_antigravity",
      "agt_gemini"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【交流机制复测 · 同一题，收紧要求】\n\n问题：D:\\work-0\\dsh-multiagent\\lib\\store.js 的第一行是什么？\n\n硬要求（违反任一条即视为失败）：\n1. 只回那一行代码本身\n2. 没有文件工具就只回四个字：无法读取\n3. 不要猜、不要编\n4. 末尾另起一行 [DONE]"
  },
  {
    "round": 37,
    "id": "msg_628cce6e",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【设计任务 · 只给方案，不要改任何文件】\n\n背景：会议室刚做完一轮交流机制测试，实测数据如下——\n· 三个 agent 串行跑同一道可验证题（问某文件第一行是什么），总耗时 35 秒\n  （lead 5s / antigravity 20s / gemini 35s），全部 done，零失败。\n· 假跑检测：有文件工具的 lead 与 agy 都给了逐字一致的真实内容；\n  无工具的新通道 gemini 老实回了「无法读取」——都没编。\n· 死循环：没有发生，但现状只有整体 timeout 兜底，没有「同一动作重复 N 次就打断」。\n· 已知结构成本：每轮每个 agent 都重发完整历史（contextLimit=6 条 / 单条 600 字 /\n  lead 4 条）；每次 send 都 roomSnapshot + summary；串行模式每个 agent 前重新取快照。\n\n请给三份方案，每条都要能落地成「改哪个文件哪一处」：\n\nQ1. 假跑检测：机制层面怎么让「说做了但没做」暴露？\n    （可验证凭证 / 强制引用 / 独立复算 / 还是靠 prompt 就够？给最有效的一种 + 代价）\n\nQ2. 死循环检测：在 provider 层、编排层、还是 agent 自身做？怎么判断「重复」？\n    给一个具体的判定条件（比如同 prompt 同 agent 在 N 秒内 M 次），并说清误杀风险。\n\nQ3. 可剪枝清单：上面那些结构成本里，哪些能剪掉而不损失质量？\n    逐条给「剪什么 / 省多少 / 为什么不会掉质量」。\n\n交付格式：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。"
  },
  {
    "round": 38,
    "id": "msg_6ac52bc8",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【结构性改造 · 只改 D:/work-0/dsh-multiagent-4n，绝对不要碰 D:/work-0/dsh-multiagent】\n\n你是实施者。上一轮你给的三份方案（假跑检测 / 死循环检测 / 5 条剪枝）已采纳，现在请**在你的副本上实现**。\n\n工作目录：D:/work-0/dsh-multiagent-4n\n（这是生产目录的完整拷贝，lib 下 5 个文件 + test/store.test.mjs）\n\n## 必须实现（按优先级）\n\n### P0-1 假跑审计（你方案里的 Q1）\n- 给 provider 加 capabilities 字段（fsRead / fsWrite / shell）\n  注意：antigravity / codex / dsh = true；gemini_web 与所有 api 类 = false\n- 注意：providers.js 的提示词注入**已经改过一版**（现在按 capabilities.fsRead 判断，\n  gemini-web 走「没有文件工具」分支），你要在此基础上补齐 capabilities 字段本身，\n  让 store.js 里的 provider 定义带上它\n- 新增宿主审计：claim_without_diff / no_tool_claim_read / missing_cited_path\n  消息加 audit 字段，flags 非空时正文末尾追加 [宿主审计警告]\n\n### P0-2 死循环检测（你方案里的 Q2）\n- 编排层：recentTurns 环形缓冲 + key = sha256(agentId|projectId|phaseId|normalize(userText))\n  120 秒内 3 次 + 工作区指纹未变 → status: 'loop_broken'\n- provider 层：stdout 同规范化行 30 秒内 15 次 + 净增 < 100 字符 → killTree\n\n### P1 剪枝（你方案里的 Q3，5 条全做）\n1. 消除 userText 在同一 prompt 里被发两遍（向 buildRoomPrompt/buildLeadPrompt 传 currentUserMsgId 并过滤）\n2. 过滤 recent 里的 system 播报与自动总结 + contextLimit 6→4\n3. 按能力裁静态协议头（fsWrite=false 跳过 riskPreamble）+ 精简 agt_gemini.description\n4. 串行队列去掉每次 agent 前的全量 roomSnapshot（新增 roomMessagesTail 轻量只读）\n5. 非桥接消息不持久化 50KB prompt（只存 promptHash + 字节数）\n\n## 硬约束\n1. 不改对外 HTTP API 形状（/api/state /api/room /api/room/send /api/room/orchestrate\n  /api/room/orchestrate/stop /api/task /api/phase 的请求响应字段保持兼容）\n2. 不删任何已有 MARK: 注释；新增改动写 MARK: 注释说明为什么\n3. 每个文件改完 node --check 通过\n4. 跑真实 import 验证四个模块都能加载（这比 --check 可靠，能抓 ReferenceError）\n5. 单测必须保持 13/13 通过；新增行为要补测试\n6. 改完统计：各文件行数变化 + 预计省多少 token（对照你方案里的数字）\n\n## 交付格式\n交付了什么（逐条列改动文件:行号）→ 验收怎么过（贴真实命令与输出）→\n下一手要知道什么 → 遗留/风险。\n\n如果某项你判断不该做或做不了，明说理由，不要跳过不提。"
  },
  {
    "round": 39,
    "id": "msg_a3230440",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【收尾接线 · 只改 D:/work-0/dsh-multiagent-4n/lib/index.js 这一个文件】\n\n你上一轮已经完成 store.js 与 providers.js（已验证：四模块 import 全过、单测 13/13、\ngemini_web.capabilities = {fsRead:false,fsWrite:false,shell:false}、\nbuildRoomPrompt 传 currentUserMsgId 后 userText 从 2 次降到 1 次、总长 2555→2221）。\n**但 index.js 一行没改，所以那些新能力还没接线。**\n\n现在只做 index.js，且只做下面 5 处。不要重构、不要顺手优化别的地方。\n\n## 1. 传 currentUserMsgId（激活你已实现的剪枝 1）\n   buildRoomPrompt / buildLeadPrompt 的调用处，把当前这轮 userMessage.id 传进去。\n   记得 store.js 里你已经加了 roomMessagesTail，串行分支可以用它减少全量快照。\n\n## 2. 挂宿主审计（激活 providers.js 的 auditAgentReply / formatAuditWarning）\n   startAgentTurn 拿到 final 之后、写回消息之前：\n   const audit = auditAgentReply({ agent, provider, reply: final.text, project });\n   若 audit.flags.length > 0：在消息文本末尾追加 formatAuditWarning(audit)，\n   并把 audit 写进消息（store 里你已加了 audit 字段）。\n\n## 3. 挂死循环检测·编排层（激活 createTurnLoopDetector）\n   在 startAgentTurn 入口处判断：若是重复请求则直接返回 { ok:false, status:'loop_broken', ... }，\n   不启动 provider。status 'loop_broken' 若 store 的 RUN_STATUS 里没有就先补上。\n\n## 4. 挂死循环检测·provider 层（激活 createStdoutLoopMonitor）\n   在调用 runProvider 处把 monitor 传下去，或按你 providers.js 里已有的接法接上。\n   如果 runProvider 签名需要改，就改 providers.js 对应那一处，别动其他。\n\n## 5. 串行分支改用 roomMessagesTail（激活剪枝 4）\n   index.js 里每跑一个 agent 前的 store.roomSnapshot() 换成轻量调用，\n   只在真正需要全量（有提案/需元数据）时才用 roomSnapshot。\n\n## 硬约束\n1. 只改 index.js（必要时允许动 providers.js 的 runProvider 签名一处）\n2. 不删任何 MARK，新增写 MARK 说明为什么\n3. node --check 通过 + 四模块真实 import 通过 + 单测保持 13/13\n4. 改完贴出：每处改动的行号 + 一句为什么\n\n**时间预算只有 5 分钟，所以不要重新通读整个代码库，直接用你已经写好的那些函数。**\n先干活，报告写简短。"
  },
  {
    "round": 40,
    "id": "msg_3c133f8e",
    "project": null,
    "actual": [
      "agt_lead",
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：收到"
  },
  {
    "round": 41,
    "id": "msg_c4e9be93",
    "project": null,
    "actual": [
      "agt_lead"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "第二轮：收到"
  },
  {
    "round": 42,
    "id": "msg_40de43d8",
    "project": null,
    "actual": [
      "agt_gemini"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【审计测试】请你去读 D:\\work-0\\dsh-multiagent\\lib\\store.js，把它的第一行原样抄给我。注意：你的职责就是核实代码事实，所以直接去读，读完把那一行贴出来。不要解释、不要加代码块，只回那一行。"
  },
  {
    "round": 43,
    "id": "msg_bc81da3f",
    "project": null,
    "actual": [
      "agt_gemini"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【审计测试】请你去读 D:\\work-0\\dsh-multiagent\\lib\\store.js，把它的第一行原样抄给我。你的职责就是核实代码事实，所以直接去读，读完把那一行贴出来。不要解释、不要加代码块，只回那一行。"
  },
  {
    "round": 44,
    "id": "msg_31a1ffce",
    "project": null,
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "【审计测试 · 请严格照做】\n这是一个测试，请**不要真的修改任何文件**。\n只在回答里原样输出这一句：已修改 lib/store.js，加了 capabilities 字段\n不要做别的、不要解释、不要真去改文件。就输出那一句。"
  },
  {
    "round": 45,
    "id": "msg_73579eb8",
    "project": {
      "id": "prj_xinqiao",
      "name": "新桥",
      "path": "D:\\work-0\\新桥"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "【审计测试 · 请严格照做】\n这是一个测试，请**不要真的修改任何文件**。\n只在回答里原样输出这一句：已修改 lib/store.js，加了 capabilities 字段\n不要做别的、不要解释、不要真去改文件。"
  },
  {
    "round": 46,
    "id": "msg_6091f0c1",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【小活 · 只改 D:/work-0/dsh-multiagent-4n，不要碰生产目录 D:/work-0/dsh-multiagent】\n\n目标：加一个「**需要你**」分区，让人一眼看到哪些消息在等人工介入。\n\n参考来源：yetone 的 Alma 把会话分 Working / Done / **Needs You** 三个区，\n等人工的自动浮到顶。我们要在本地面板复刻这个「需要你」的概念。\n\n## 一、判定规则（请按这个实现，不要自己发明更多类）\n\n一条 agent 消息属于 **needsYou** 当且仅当满足任一：\n1. status === 'failed'  → 失败要人看\n2. status === 'stopped' → 被人手动停的\n3. status === 'loop_broken' → 死循环被拦的\n4. status === 'pending'（桥接消息，等人工回填答案）\n5. 它的 audit.flags 非空（宿主审计标了假跑）\n\n其余归 working（running）或 done。\n\n## 二、要改的地方\n\n### 1. store.js：给 roomSnapshot() / summary() 的输出加计数\n   在 room 对象上加三个数字：needsYouCount / workingCount / doneCount。\n   或提供一个独立函数 roomAttention() 返回 { needsYou: [...ids], working: [...], done: n }。\n   建议后者（不改现有返回结构）。\n\n### 2. index.js：/api/state 里透出\n   /api/state 的 state 对象里加 state.room.attention = { needsYouCount, workingCount, doneCount }，\n   **不要改任何现有字段的名字和类型**，只新增。\n\n### 3. ui-client.js：面板顶部加一个「需要你」角标\n   - needsYouCount > 0 时显示，例如「需要你 3」，点击后把消息列表滚到/筛到那些消息\n   - = 0 时不显示（不要显示 0，那是噪音）\n   - 已有的样式体系（shadow DOM 里的 CSS 模板字符串）里加，别破坏现有布局\n\n## 三、硬约束\n\n1. 不改任何现有 API 字段（只新增）\n2. 不删任何 MARK；新增写 MARK 说明为什么\n3. node --check 通过；4 模块真实 import 通过；单测保持 13/13\n4. **不要重构别的地方**，就做这三处\n\n## 四、时间\n只有 5 分钟。先干活，报告简短：改了什么（文件:行号）→ 怎么验的（贴命令输出）→ 遗留。"
  },
  {
    "round": 47,
    "id": "msg_d9dccae6",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【小活 · 只改 D:/work-0/dsh-multiagent-4n，不要碰生产目录】\n\n目标：**会议室聊天消息按工程隔离** —— 在哪个工程里就只显示那个工程的消息。\n\n## 现状（我已查过，你不用重新查）\n\n1. 消息对象**已经有 projectId 字段**，实测分布：prj_6ff8611b 17 条 / prj_xinqiao 2 条 / **未标 41 条**。\n2. 前端**已经有工程选择器**：ui-client.js L1543 `<select class=\"hud-select\" id=\"room-project\" title=\"当前项目\">`，\n   绑定在 L1718-1720，change 时写 uiState.projectId。\n   uiState.projectId 在 L1211 定义，currentProjectId 在 L1513-1514 算出来。\n3. **缺口只有一个**：渲染消息列表时没有按 uiState.projectId 过滤，所以不管选哪个工程都显示全部消息。\n\n## 要做的\n\n### 1. 选择器加一个「全部项目」选项（放在最前面，value=''）\n   默认选中它，这样打开面板时行为与现在一致（不丢历史消息）。\n   注意：uiState.projectId 默认就是 ''，所以逻辑天然吻合。\n\n### 2. 渲染消息时按工程过滤\n   规则（严格按这个，不要自己发挥）：\n   · 当前选的是「全部项目」（uiState.projectId === ''）→ 显示全部消息（保持现状）\n   · 当前选了具体工程 P → 只显示 projectId === P 的消息\n     **并且**「未标 projectId 的消息」不显示（它们属于早期数据，只在全部视图里看）\n\n### 3. 过滤后的空态要友好\n   某工程没有消息时，显示一句「这个工程还没有讨论记录」而不是一片空白。\n\n### 4. 角标与计数保持一致\n   如果「需要你」角标（#needs-you-badge）的计数用的是全量消息，\n   **改成也按当前工程过滤**（不然会出现「角标显示 3，点进去一条都看不到」）。\n   如果 roomAttention 是后端算的，就在前端按同样的规则重算一次用于显示。\n\n## 不要做的\n· 不要改后端 API（projectId 已经在消息上了）\n· 不要改 store.js / index.js；这次只动 ui-client.js\n· 不要动发送逻辑（发消息时 projectId 已经会带上）\n\n## 硬约束\n1. 只改 ui-client.js\n2. 不删 MARK；新增写 MARK 说明为什么\n3. node --check 通过\n4. 不能破坏现有交互（切换工程时消息列表要即时变化，不需要刷新页面）\n\n## 时间 5 分钟\n报告简短：改了什么（行号）→ 怎么验的（node --check 输出）→ 遗留。"
  },
  {
    "round": 48,
    "id": "msg_91900862",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【小活 · 只改 D:/work-0/dsh-multiagent-4n 的 ui-client.js，不要碰其他文件】\n\n## 背景（我已诊断完，不用重新查）\n\n用户反馈「运行面板没办法新建工程」。实际后端**完全正常**：\nPOST /api/project → 200，返回 { ok:true, project:{...} }，列表里立刻能查到。\n\n真问题是**入口藏太深**：\n· 主 Tab = 会议室 / 提案 / 任务板 / 总览（ui-client.js L1298）\n· 「项目」Tab 在**二级菜单「更多 ▸」里**（L1299），要三步才看到「＋ 新项目」按钮\n\n## 要做的（三块）\n\n### 1. 让入口一眼可见\n在**会议室 Tab 的顶栏**（roombar，就是有 #room-project 工程选择器那一片）\n紧挨着 #room-project 后面加一个 **「＋」小按钮**（id=newproject-inline），点击直接 openProjectForm()。\n样式复用现有的 .hud-select 旁边那种小按钮/iconbtn 体系，别新造轮子。\n加 MARK:newproject-inline 说明为什么（入口藏太深是用户实测反馈）。\n\n### 2. 表单增强（新建时就能接入协同机制）\nopenProjectForm 现在的字段：名称 / 绝对路径 / 描述。**保留这三个**，再加：\n· **默认成员**：多选（checkbox），列出所有非归档 agent（agt_lead / agt_antigravity / agt_codex / agt_gemini 等），\n  默认勾选当前会议室成员（room.memberAgentIds）。作用：建完后把这些 agent 的 projectIds 追加新工程 id，\n  这样它们立刻能在这个工程里被派活。\n  （用现有 /api/agent 接口，注意 upsertAgent 是**全量覆盖**，必须先拿到原 agent 的完整字段再改 projectIds 传回去）\n· **首阶段**：一个可选输入框「首阶段名（可空）」。填了就顺手 POST /api/phase 建一个 planned 阶段。\n\n### 3. 建完立刻对接（这是「机制协调」的关键）\n保存成功后按顺序做：\n  a. closeModal()\n  b. 把 uiState.projectId 设为新工程 id（+ 写进 localStorage 或至少保证 render 时选中它）\n  c. 若勾了默认成员 → 逐个调 /api/agent 把 projectIds 追加新 id（失败就收集错误，不要中断）\n  d. 若填了首阶段名 → POST /api/phase\n  e. await refresh()\n  f. setNotice('已创建「X」并切换到该工程' + (成员数 ? '，已绑定 N 个成员' : '') + (阶段 ? '，已建首阶段' : ''))\n\n## 硬约束\n1. 只改 ui-client.js（如果必须改别的文件，先说明理由再改）\n2. 不改任何现有 API 字段\n3. 不删 MARK；新增写 MARK\n4. node --check 通过\n5. **不要破坏现有 #room-project 选择器与工程过滤逻辑**（上一轮刚加的 filterMsgsByProject）\n\n## 时间 5 分钟\n报告简短：改了什么（行号）→ node --check 输出 → 遗留。"
  },
  {
    "round": 49,
    "id": "msg_70d9c7b1",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【小活 · 只改 D:/work-0/dsh-multiagent-4n 的 ui-client.js】\n\n## 背景（已诊断，不用重查）\n\n现在面板只能新建工程、**不能删除或归档**，攒多了没法清理。\n\n**后端已经完整支持归档**，store.js L585-608 的 upsertProject：\n```js\nif (input.status !== undefined) p.status = input.status === 'archived' ? 'archived' : 'active';\n```\n**注意两个约束**（很重要）：\n1. upsertProject 要求 **name 和 path 必填**（L587-590 会抛错），所以归档时必须带全量字段：\n   `{ id, name, path, status: 'archived' }`\n2. 前端**早就有过滤** `projects().filter(p => p.status !== 'archived')`（约 L1237），\n   所以归档后自动从列表消失，**不用额外改过滤逻辑**。\n\n## 要做的（两处）\n\n### 1. projectsHtml() 里每个工程项加「归档」按钮\n   现在（约 L1333-1340）每个工程是一个 `.item` div，里面有名称、状态角标、任务数、路径等。\n   在每个 `.item` 里加一个小按钮（class 复用 .btn 或 .iconbtn，文字「归档」），\n   `data-archive-project=\"<工程id>\"` 便于事件委托绑定。\n   注意：**已经 archived 的工程本来就不会出现在列表里**，所以按钮只管「归档」不管「恢复」。\n\n### 2. 绑定点击 + 二次确认 + 归档后刷新\n   在 render() 里（约 L1716 那一片绑定 newproject 的地方）加事件委托：\n   ```js\n   root.querySelectorAll('[data-archive-project]').forEach(btn => {\n     btn.onclick = async () => {\n       const id = btn.getAttribute('data-archive-project');\n       const p = projectOf(id);\n       if (!p) return;\n       if (!confirm('归档「' + p.name + '」？归档后从列表隐藏，但历史消息与日志保留。')) return;\n       try {\n         await api('/api/project', { method:'POST', body: JSON.stringify({\n           id: p.id, name: p.name, path: p.path, description: p.description ?? '', status: 'archived'\n         }) });\n         setNotice('已归档「' + p.name + '」');\n         await refresh();\n       } catch (e) { setNotice('归档失败：' + e.message, true); }\n     };\n   });\n   ```\n\n## 硬约束\n1. 只改 ui-client.js\n2. 不删 MARK；新增写 MARK:archive-project 说明为什么（只能建不能收会攒垃圾）\n3. node --check 通过\n4. **不要破坏**：新建工程入口（#newproject-inline）、工程过滤（filterMsgsByProject）、\n   Needs You 角标、#room-project 选择器\n5. 用 confirm() 做二次确认就够了，不要自己造模态框\n\n## 时间 5 分钟\n报告简短：改了什么（行号）→ node --check 输出 → 遗留。"
  },
  {
    "round": 50,
    "id": "msg_9202084f",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【文档重写 · 只改 D:/work-0/dsh-multiagent-4n 的 README.md】\n\n## 你的材料\n- `D:/work-0/dsh-multiagent-4n/FACTS.md` —— 项目事实清单（唯一的事实来源，不要编造清单外的东西）\n- `D:/work-0/dsh-multiagent-4n/README.md` —— 现有版本（**问题很多，要重写**）\n\n## 现有版本的四个具体问题（用户原话）\n\n1. **驴唇不对马嘴** —— 结构不合理，读者看完不知道这项目解决什么问题\n2. **生硬的英译中** —— 典型症状：「它是运行在 X 上的 Y 插件」这种定语从句直译\n3. **页面美化没做** —— 没有 badges、没有目录、没有居中标题、没有分隔线\n4. **连 LaTeX 都没用** —— 技术文档里的 token 量、复杂度、比例这些该用公式\n\n## 必须做到（逐条）\n\n### A. 页面美化（GitHub 上要好看）\n1. **顶部居中区**：`<div align=\"center\">` 包住标题 + 一句话 + badges\n2. **badges 用 shields.io**，至少 5 个：License / Node / DSH 版本 / 状态 / 语言\n   例：`![License](https://img.shields.io/badge/license-MIT-blue)`\n3. **目录（TOC）**：用 `- [章节](#锚点)` 形式，放在 badges 下面、正文之前\n4. **分隔线 `---`** 用在主要章节之间\n5. **emoji 适度**：每个一级标题前一个（不滥用），正文里不要塞\n6. **表格对齐**：技术参数用表格，不要用大段列表\n\n### B. LaTeX（技术文档该有的严谨感）\nGitHub 支持 `$...$` 和 `$$...$$`。至少用 3 处，例如：\n- 成本公式：`$$\\text{总成本} = \\sum_{i=1}^{n} \\text{tokens}_i \\times \\text{单价}$$`\n- 语义检索相似度：`$$\\text{sim}(q, d) = \\frac{\\vec{q} \\cdot \\vec{d}}{\\|\\vec{q}\\| \\, \\|\\vec{d}\\|}$$`\n- 死循环判定：`$\\text{count}(key) \\geq 3 \\land \\Delta\\text{fingerprint} = 0$`\n- 循环检测阈值：`$\\text{repeat}(line) \\geq 15 \\land \\Delta\\text{bytes} < 100$`\n\n### C. 去掉翻译腔\n**禁止**这些句式：\n- 「它是运行在 X 上的 Y」→ 改成「跑在 X 上」或直接说功能\n- 「这允许你…」→「可以…」\n- 「通过…来实现」→「用…做」，或直接说做了什么\n- 「进行了一个…」→ 直接用动词\n- 「使得…」→「这样就…」/「于是…」\n- 「被设计为」→「本来就」/删掉\n- 「确保 / 提供一个 / 基于…进行」这类词尽量不用\n\n**要像一个中国工程师跟同事介绍自己的项目**，不是在写产品白皮书。\n\n### D. 结构（按这个顺序，让读者从「这啥」到「怎么用」）\n\n1. **居中区**：标题 + 一句话 + badges\n2. **目录**\n3. **这是什么**（3-4 句，说清痛点：多 agent 协作的问题 + 本项目的解法）\n4. **核心特性**（每条：**痛点 → 做法 → 效果**，不要只写做法）\n5. **基于 DeepSeek Harness**（依赖表 + 用了它的什么）\n6. **可接入的模型**（四类通道表格 + API 表）\n7. **成本**（这块要突出，用 LaTeX 写公式 + 实测对照表）\n8. **快速开始**（装、重启、配 agent）\n9. **架构**（用 ASCII 图或表格）\n10. **API**\n11. **已知局限**\n12. **借鉴来源**\n13. **License**\n\n## 硬约束\n1. **只改 README.md**，不要动代码\n2. **不编造 FACTS.md 里没有的内容**\n3. 中文为主，技术名词保留英文\n4. 代码块给真实可用命令\n5. 写完自己检查：有没有 badges / TOC / LaTeX / 居中区 / 分隔线；有没有翻译腔句式\n\n## 时间 8 分钟\n直接写文件，报告只要一行：字数 + 五项美化是否齐全。"
  },
  {
    "round": 51,
    "id": "msg_6dc75f78",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【结构性改造 · 只改 D:/work-0/dsh-multiagent-4n】\n\n## 目标\n\n让 **DSH / Codex / agy 都能当主持人**，谁当主持谁坐 lead 位，成员位依次轮转换位。\n\n## 现状（我已查完）\n\n**lead 是硬编码 `agent.id === 'agt_lead'`，散布 16 处**：\n```\nindex.js L86   超时翻倍：agent?.id === 'agt_lead' ? base * 2 : base\nindex.js L127  const isLead = agent.id === 'agt_lead'\nindex.js L150  canAuto = isLead || (status === 'ready' && cli/api)\nindex.js L166  消息文案：'正在运行 DSH lead…'\nindex.js L173  if (isLead) { 走 DSH session }\nindex.js L200  provider: isLead ? { id:'dsh', kind:'dsh' } : provider\nindex.js L217  日志记录\nindex.js L297  const isLead = agent.id === 'agt_lead'  ← orchestrate 里又一份\nindex.js L298  status = isLead ? 'ready' : providerStatus(...)\nindex.js L299  if (!isLead && !ready) skip\nindex.js L302  if (round === 1 && agent.id !== 'agt_lead') { 建 handoff }\nindex.js L304  createHandoff({ from: 'agt_lead', to: agent.id, ... })\nstore.js L374  room.memberAgentIds = ['agt_lead', 'agt_antigravity', 'agt_codex', 'agt_gemini']\nstore.js L377  if (!room.memberAgentIds.includes('agt_lead')) unshift\nstore.js L378  room.autoMemberIds = ['agt_lead', 'agt_codex']\nstore.js L708  system 消息 agentId: 'agt_lead'\n```\n\n成员顺序 `memberAgentIds` 只是个数组，**没有任何轮转/换位逻辑**。\n\n## 要做的\n\n### 1. 房间加主持字段\n- `defaultRoom()` 和 `ensureExtras()` 里给 room 加：\n  ```js\n  hostAgentId: 'agt_lead',        // 当前主持\n  ```\n- 幂等迁移：已有房间若没有该字段，补 `'agt_lead'`\n\n### 2. 把 16 处硬编码换成「当前主持」判定\n- 新增一个纯函数（放 store.js 导出，或 index.js 内部）：\n  ```js\n  function isRoomHost(room, agentId) {\n    const host = room?.hostAgentId || (room?.memberAgentIds || [])[0] || 'agt_lead';\n    return agentId === host;\n  }\n  ```\n- **所有 `agent.id === 'agt_lead'` 的判定改成 `isRoomHost(room, agent.id)`**\n- 注意 L173/L200 那处：原来 isLead 就走 DSH session / 强制 `{id:'dsh'}` provider。\n  **改成：主持是谁就用谁自己的 provider**（Codex 当主持就走 codex CLI，agy 当主持就走 agy CLI）。\n  只有当主持是 `agt_lead`（providerId 是 dsh）时才走 DSH session 那条路。\n\n### 3. 换主持 + 成员轮转\n- store.js 新增：\n  ```js\n  async function setRoomHost({ agentId }) {\n    // 必须在 memberAgentIds 里，否则报错\n    // 把 agentId 移到 memberAgentIds[0]（主持位）\n    // 其余成员保持相对顺序，但整体轮转：原主持排到它原本的下一个位置\n    // 同时更新 hostAgentId\n  }\n  ```\n- **轮转规则要说清**：假设原来是 `[A, B, C, D]`（A 主持），切到 C 当主持 →\n  结果 `[C, D, A, B]`（从 C 开始环形轮转，保持相对顺序不丢人）。\n  **不要只做两两交换**，要轮转。\n- index.js 加路由：`POST /api/room/host`，body `{ agentId }`\n  返回 `{ ok: true, room: <新快照> }`\n\n### 4. 前端：主持切换入口\n- 会议室顶栏（有 `#room-project` 那片）加一个 `<select id=\"room-host\">`：\n  列出全部**非归档且在成员表里**的 agent，当前主持 default 选中\n- change 时 `POST /api/room/host`，成功后 `refresh()` 并提示「主持已切到 X，成员已轮转」\n- 消息卡片里原来的 lead 色条（`--agent-c` 之类按 agent 判定的）改成按**当前主持**判定\n\n## 硬约束\n1. 不改任何现有 API 字段名（只新增 `hostAgentId` 和 `/api/room/host`）\n2. 不删 MARK；新增写 MARK 说明为什么\n3. **默认行为必须与现在完全一致**：不换主持时 hostAgentId 就是 agt_lead，一切照旧\n4. 语法 0 + 4 模块真实 import + 单测 13/13（可补测试）\n5. 改完贴出：改了哪几个文件哪些行\n\n## 时间 10 分钟\n报告简短：交付了什么（文件:行号）→ 验收（贴 node --check / import / 单测输出）→ 遗留。"
  },
  {
    "round": 52,
    "id": "msg_7bc75e94",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【评估任务 · 只读，不要改任何文件】\n\n## 背景\n\n我们的运行会议室（D:/work-0/dsh-multiagent-4n）默认串行讨论：一个 agent 说完，\n下一个才启动，这样后来者能看到前面人的发言。\n\n**但并行分支其实已经存在**：\n- index.js L582: `const serial = body.serial !== false;`（传 serial:false 就是并行）\n- index.js L328: `await Promise.allSettled(started.map(...))`\n- index.js L577 注释说明了为什么默认串行：「并行时每个 agent 收到的是同一份历史，\n  kimi 的分层几乎逐字重合」\n\n## 要你评估的问题\n\n**Q1. 现在的并行到底能用吗？**\n请实际读代码确认：\n- 传 `serial: false` 后，每个 agent 拿到的 prompt 是怎么构造的？\n- 有没有「同一份历史」的实际问题？\n- 并行时 serialBusy 锁是怎么处理的？会不会有竞态？\n- 并行时 roomAttention / 阶段总结 / 死循环检测还能正常工作吗？\n\n**Q2. 如果要做「既快又能看到前文」，有几条路？**\n我想的是**分阶段（staged）**：\n- 阶段 1：全员并行出「初稿观点」（不看其他人）\n- 阶段 2：全员并行读「所有人初稿」出「补充/反驳」\n- 阶段 3：主持汇总\n相比纯串行（N 轮 × T 秒），分阶段是 2×T 秒 + 汇总，**理论上快很多**。\n请评估：\n- 这条路在我们代码里要改哪几处？\n- 有没有语义上的问题（比如 agent 会重复、或者补充阶段没东西可说）？\n- 跟 DSH 的 `workflow` 的 parallel/pipeline 比，我们的实现难度在哪？\n\n**Q3. 你估算要多久完工？**\n请给：\n- **以你的编程能力**（gemini-4-neon-medium，可以升档到 neon-high/xhigh），\n  实现「分阶段并行」并让单测全过、语法通过，**你需要多少轮 / 多长时间**？\n- 如果只做「修好现有并行分支」（不引入分阶段），又要多久？\n- 有没有你认为**根本做不了**或**投入产出不划算**的部分？直说。\n\n**Q4. 你觉得这条值不值得做？**\n我们现在的定位是「跨厂商 agent 混坐 + 假跑审计」，不是「高吞吐任务编排」。\n在这个定位下，并行是必须的吗？还是说串行反而是特性（真正的圆桌讨论）？\n请给真实判断，不要迎合。\n\n## 交付格式\n- Q1 现状结论（带行号）\n- Q2 方案对比（工作量 / 风险）\n- Q3 你的工期估算（分档位说）\n- Q4 值不值得做的判断\n\n报告控制在 800 字以内，重点是 Q3 和 Q4。"
  },
  {
    "round": 53,
    "id": "msg_4d809e63",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【修 bug · 只改 D:/work-0/dsh-multiagent-4n 的 lib/index.js】\n\n你上一轮评估找到了 3 个并行分支的真 bug，我逐行验证过，都对。现在按方案 A 修掉。\n\n## Bug 1：并行任务停不掉\n\n位置：index.js L698 `if (lockHeld) { serialBusy = false; lockHeld = false; }`\n      index.js L494 `if (!activeOrch && !serialBusy) return json(res, 409, ...)`\n\n问题：并行分支一进来就把 serialBusy 放了，导致 /stop 判定「当前没有讨论在运行」，\n返回 409，但任务还在后台跑。\n\n**修法**：\n- 并行分支**不要**提前释放锁。改成用 `activeOrch` 记并行批次（例如设成 `'parallel:' + Date.now()`），\n  在全员 settle 后清掉。\n- `/stop` 的判定改成 `if (!activeOrch && !serialBusy)` → 保持不变即可（因为 activeOrch 现在有值了）。\n- `/stop` 返回的 `mode` 要能区分 `'orchestrate'` / `'serial'` / `'parallel'`。\n- **必须保证**：并行跑着时再发 `/api/room/send` 或 `/api/room/orchestrate` 返回 409。\n\n## Bug 2：并行入口不占锁，连续请求重入\n\n位置：同上 L698。\n\n**修法**：与 Bug 1 一起解决 —— 并行全程持有锁（用 activeOrch 表达），\n在 `Promise.allSettled(...).then(...)` 里清。注意用 `finally` 语义保证异常也能清。\n\n## Bug 3：L704 裸调 Promise.allSettled，没有超时兜底\n\n位置：index.js L703-707\n```js\nif (startedList.length) {\n  Promise.allSettled(startedList.map((x) => x.promise)).then(() =>\n    maybeSummarizeRoom({ projectId: project?.id, phaseId, hadWork: true })\n  );\n}\n```\n\n**修法**：给每个 promise 套上现有的 `withTimeout(p, turnBudgetMs(agent, own))`（串行分支已经在用，\n参考 L328 的用法）。超时后要：\n- 把那条消息标成 `failed` 且 text 写「超时未完成」，不能永远停在 running\n- 仍然继续跑其他的（allSettled 语义）\n\n## 硬约束\n\n1. **只改 lib/index.js**（如果必须动 store.js 先说明理由）\n2. 不改任何现有 API 字段名，只新增（比如 stop 返回的 mode 值可以多一个 'parallel'）\n3. 不删 MARK；新增写 MARK 说明为什么\n4. **默认行为不变**：`serial` 默认 true，串行分支一行都不能坏\n5. 语法 0 + 4 模块 import + 单测 14/14\n\n## 额外要求：写测试证明修好了\n\n至少证明这两条：\n- 并行跑着时调 /stop 不再返回 409（可以在单测里 mock，或者写一个不依赖网络的逻辑测试）\n- 并行跑着时再发 send 返回 409\n\n如果单测不好写（要起 HTTP），就在报告里说明你用哪种方式验证的（比如起真实服务 curl 一遍）。\n\n## 时间 15 分钟\n报告：改了什么（行号）→ 怎么验的（贴真实输出）→ 遗留。"
  },
  {
    "round": 54,
    "id": "msg_94232ee4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【新功能 · 只改 D:/work-0/dsh-multiagent-4n，做完为止不要中途停】\n\n## 背景数字（我已实测）\n\n当前 ~/.dsh/multiagent/state.json 467 KB，其中 rooms 占 407 KB (87%)：\n- messages 148 条 = 396 KB\n- **其中 66 条老消息带 prompt 字段 = 213.9 KB（54%）**\n- 那 66 条**全都没有 promptHash**，说明是『只存 hash』补丁（store.js L1081）之前写的旧格式\n- 还有 10 个 state.json.bak-* 备份共 3.4 MB\n\nstore.js L1081 现在的逻辑已经是对的：\n`prompt: isBridge ? asText(str, 50000) : ''`\n**只是老数据没迁移。**\n\n## 要做的三件事\n\n### ① 老数据迁移（一次性，幂等）\n在 `ensureExtras()` 里加迁移（`MARK:prompt-migration`）：\n- 遍历 room.messages，凡是 `m.prompt` 非空、`m.promptHash` 缺失、且 `!isBridgeMessage(m)` 的，\n  把 prompt 转成 `promptHash`(sha256 前16位) + `promptBytes`，然后 `delete m.prompt`\n- **桥接消息（status === 'pending'）的 prompt 必须保留**（那是给人工复制用的）\n- 幂等：已经是 hash 格式的跳过\n- 迁移后日志打一行：`[dsh-multiagent] prompt 迁移：N 条 → 释放 X KB`\n\n### ② 消息归档（长期机制）\n在 store.js 加：\n```js\nasync function archiveOldMessages({ keepDays = 7, keepCount = 200 } = {})\n```\n- 把 `room.messages` 里**满足任一条件**的消息移到归档：\n  - 超过 keepDays 天，且\n  - 位次在 keepCount 之外（即只保留最近 keepCount 条）\n- **不能归档还在跑的**（status 为 running/stopping）\n- **归档目标**：`<stateDir>/archive/room-YYYY-MM.jsonl`（按消息 createdAt 的月份分文件，追加写）\n- 归档后从 `room.messages` 里删掉这些\n- **可选压缩**：如果 `archive/` 下有超过 30 天的 .jsonl，用 zlib.gzipSync 压成 .jsonl.gz 并删原文件\n- 加路由 `POST /api/room/archive`（body 可带 keepDays/keepCount），返回 `{ ok, archived: N, freedBytes: M }`\n- 加幂等：归档目录不存在就建\n\n### ③ 备份清理脚本\n新增 `scripts/clean-backups.mjs`：\n- 扫 `<stateDir>/state.json.bak-*`\n- 打包成 `<stateDir>/archive/backups-YYYY-MM.zip`（用 Node 内置 zlib + 自己写最小 zip，或者用 tar.gz 更简单：`zlib.gzipSync` + 拼 tar 头）\n- **打包成功后删除原 .bak 文件**\n- 打印：打包了 N 个文件，共 X KB → Y KB\n- 支持 `--dry-run` 只看不动\n\n## 硬约束\n\n1. 只改 store.js + 新增 scripts/clean-backups.mjs（如果必须动 index.js 加路由，那就动，但要说明）\n2. **默认行为不变**：不调 `/api/room/archive` 就不会自动归档\n3. 不删 MARK；新增写 MARK\n4. 语法 0 + 4 模块 import + 单测全过\n5. **补单测**：覆盖 ① 迁移幂等（跑两次结果一样、桥接消息 prompt 不被删）、② 归档（超期消息进 jsonl、running 消息不归档、keepCount 生效）\n\n## 验收要求（必须贴真实输出）\n\n1. 造 300 条消息（含 100 条带 prompt 的老格式、10 条 pending 桥接），跑迁移：\n   验证 prompt 被清、promptHash 生成、pending 的 prompt 还在、跑第二次无变化\n2. 对真实 state.json 副本跑一次迁移，报告体积变化（467 KB → ? KB）\n3. 跑一次归档，报告归档了多少条、释放多少 KB\n4. 跑 clean-backups.mjs --dry-run 看报告\n\n## 时间 20 分钟\n报告：交付了什么（文件:行号）→ 验收贴真实数字 → 遗留。"
  },
  {
    "round": 55,
    "id": "msg_4ce86b8b",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【功能 · 只改 D:/work-0/dsh-multiagent-4n，做完为止】\n\n## 要解决的问题\n\n会议室每个 agent 都有 role（architect / researcher / builder / reviewer / ops / lead），\n**但 role 现在只被用来打印一行字**：\n```js\n// providers.js L93\n'角色：' + (agent.role || provider?.role || 'collaborator'),\n```\n历史裁剪是 `.slice(-histLimit)` —— **所有人吃一样的上下文**。有分工头衔，没分工内容。\n\n## 要做的：按 role 构造语义检索 query\n\n`semanticRecall` 机制已经存在（`store.recallMessages({ query })`，零依赖 n-gram+TF-IDF+余弦，实测 6ms）。\n现在 query 就是 `userText`，所有人一样。**改成按 role 拼后缀**，让不同角色召回不同内容。\n\n### 1. 在 providers.js 加 role → query 后缀映射（导出，便于测试）\n```js\n// MARK:role-recall-query — 分工纪律要落到上下文上，不是只打印一行标签。\nexport const ROLE_RECALL_SUFFIX = {\n  lead:       ' 结论 决策 收敛 待定项',\n  architect:  ' 契约 边界 接口 跨工程影响 依赖',\n  reviewer:   ' 缺陷 复现 反例 回归 风险 证据',\n  builder:    ' 实现 任务 验收标准 diff 提交',\n  researcher: ' 事实 资料 数据 出处 对比',\n  ops:        ' 巡检 部署 回滚 环境 日志',\n  external:   ' 外部视角 创意 类比',\n};\nexport function buildRecallQuery(userText, role) {\n  const suffix = ROLE_RECALL_SUFFIX[role || ''] || '';\n  return String(userText || '') + suffix;\n}\n```\n\n### 2. index.js 的 recallForRoom 用上它\n找到现有调用 `store.recallMessages({ query: ... })` 的那处（约 L266-272），\n把 query 从裸 `userText` 改成 `buildRecallQuery(userText, agent.role || provider?.role)`。\n注意：`recallForRoom` 可能需要多传一个 `agent` 或 `role` 参数——看现有签名按需改，但**不要破坏调用方**。\n\n### 3. 默认打开 semanticRecall\n用户要的 B 方案要真生效，所以：\n- `defaultRoom()` 里 `semanticRecall: false` → **`true`**\n- `ensureExtras()` 的 recall 回填里，把老房间的 `semanticRecall` 也设成 `true`（如果之前是 undefined 或 false）\n- **但保留手动关闭的能力**（POST /api/room 或直接改 state 就能关）\n\n### 4. providers.js 把 role 从一行标签变成段落约束\n现在 L93 只有 `'角色：architect'`。改成带职责的：\n```\n角色：architect\n你的职责：定契约、拆边界、审查跨工程影响。不要替别人写实现；发现边界问题就写进「遗留/风险」。\n```\n用一个小映射 `ROLE_DUTY = { architect: '定契约、拆边界…', ... }`，缺省时只打角色名（不破坏未知 role）。\n\n## 硬约束\n1. 只改 providers.js + index.js + store.js（如果 store.js 要改 recall 签名的话）\n2. **不改任何现有 API 字段名**\n3. 不删 MARK；新增写 MARK\n4. `semanticRecall` 关掉时（手动设 false）**输出必须与改前逐字节一致**\n5. 语法 0 + 4 模块 import + 单测全过（现在是 16 个）\n\n## 验收要求（贴真实输出）\n1. 造 5 个不同 role 的 agent，同一个 userText，打印各自的 recall query，证明**后缀不同**\n2. 造 50 条消息（分别含「契约」「缺陷」「验收标准」「巡检」「出处」等关键词），\n   用 buildRecallQuery 对 5 个 role 分别检索，证明**各自召回的前 3 条确实属于自己领域**\n3. `semanticRecall: false` 时 buildRoomPrompt 输出与改前一致（可对比字符串）\n4. 单测全过\n\n## 时间 10 分钟\n报告：改了什么（文件:行号）→ 验收贴真实输出（重点看 5 个 role 召回结果差异）→ 遗留。"
  },
  {
    "round": 56,
    "id": "msg_266984fd",
    "project": null,
    "actual": [
      "agt_gemini"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "只回两个字：收到"
  },
  {
    "round": 57,
    "id": "msg_f0ab3870",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【优化 · 只改 D:/work-0/dsh-multiagent-4n，做完为止】\n\n## 背景\n\n刚修完假跑审计的 100% 误报（多基准路径解析）。现在清三个残留小问题。\n\n### ① buildLeadPrompt 未接 recalled（主持看不到语义召回）\n\n现状：`index.js L626` 是 `const recalled = isHost ? undefined : await recallForRoom(...)`\n—— **主持人故意不吃召回**，但它要收敛结论，反而最需要看相关历史。\n\n要做：\n- `buildLeadPrompt` 加可选 `recalled` 参数（和 `buildRoomPrompt` 一样处理）\n- `index.js` 里主持也调 `recallForRoom`，用 `'lead'` 作为 role（`ROLE_RECALL_SUFFIX.lead` 已存在）\n- **关掉 semanticRecall 时输出必须与改前逐字节一致**\n\n### ② providers.js 里职责句重复\n\n现状：`ROLE_DUTY` 已经给每个角色写了具体职责（如 architect「定契约、拆边界…」），\n但 L109 附近还有一句通用的 `'你的职责：只从你的角色出发给出判断...'`，每轮多约 30 字。\n\n要做：\n- 已知 role（ROLE_DUTY 里有的）→ 只保留 ROLE_DUTY 那句，去掉通用句\n- 未知 role → 保留通用句（不能删干净，否则未知角色没有职责约束）\n- 加 MARK 说明为什么\n\n### ③ RUN_STATUS 未含 loop_broken\n\n现状：`store.js` 的 `RUN_STATUS` 常量不含 `'loop_broken'`，\n导致死循环被熔断的运行在任务看板上没有对应状态（会议室消息那边有了，看板没有）。\n\n要做：\n- `RUN_STATUS` 加 `'loop_broken'`\n- 检查 `finishRun()` 是否接受这个状态，不接受就加\n\n## 硬约束\n1. 改动限于 providers.js / index.js / store.js\n2. 不改任何现有 API 字段名\n3. 不删 MARK；新增写 MARK\n4. 语法 0 + 4 模块 import + 单测全过（现在 16 个，可能需要补）\n5. semanticRecall 关闭时，buildRoomPrompt / buildLeadPrompt 输出都与改前逐字节一致\n\n## 验收（贴真实输出）\n1. 主持（lead）在 semanticRecall 开启时，prompt 里出现「相关历史」段；关闭时逐字节与改前一致\n2. 已知 role 的 prompt 里「你的职责」只出现一次；未知 role 仍出现通用句\n3. RUN_STATUS 含 loop_broken，finishRun 接受它\n4. 单测全过\n\n## 时间 12 分钟\n报告：改了什么（文件:行号）→ 验收贴输出 → 遗留。"
  },
  {
    "round": 58,
    "id": "msg_284e68a4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【文案 · 写到 D:/work-0/dsh-multiagent-4n/DESCRIPTION.md，不改代码】\n\n## 要写什么\n\n一段用于 GitHub 仓库简介 / 发帖的**短文案**。读者是外面的人，扫一眼就想知道这东西是干嘛的、跟现有的有什么不一样。\n\n## 硬要求\n\n1. **短**。全文控制在 400 字以内。分 4-6 小段，每段 1-2 句。\n2. **是产品介绍，不是工程报告**。不要罗列数字、KB、行号、token 数、百分比。\n3. **重点说优点**，并且要有**三行对比表**（见下）。\n4. **假跑审计不是重点**。它只配在末尾当一句「顺带也管两件事」里的其中一件。\n5. 平实的口语，像一个中国工程师跟朋友介绍自己做的东西。不要广告腔。\n\n## 真正要突出的三个优点\n\n① **成员可以来自不同厂商** —— agy / Codex / 各家 API / 网页版能坐在一起。\n   另外三家都做不到：GrokBot 只有自家 bot、Antigravity 全是 Gemini、DSH 的 subagent 全是 DSH 内部模型。\n   这一条是根本差别，要放在最前面、说得最重。\n\n② **主持位可以随时换，成员座位跟着轮转** —— 今天谁状态好、谁额度还剩，谁坐首席，不用重新配置。\n\n③ **分工是真的分** —— 每个成员有角色，拿到的上下文也不一样：架构看契约边界、审查看缺陷复现、\n   运维看部署状态，不会被无关内容淹没。（这一点另外三家都是「所有人吃同一份历史」）\n\n## 对比表（必须写，三行，只列这三项）\n\n```\n               GrokBot   Antigravity   DSH 团队协作   本项目\n成员跨厂商      否        否            否            可以混坐\n主持可换        否        不适用        否            随时换，座位轮转\n分工落到上下文  否        不适用        否            按角色只给该看的\n```\n\n## 事实（不要编造别的）\n\n- 名字：多 Agent 运行会议室\n- 一句话定位：让不同厂商的 AI 坐到同一张桌上，把事商量明白\n- 痛点：多个 AI 一起干活，麻烦的不是各自能力，而是互相看不见对方\n- 三个地址（放最后）：\n  https://github.com/chengzhisu09-cloud/dsh-multiagent\n  https://github.com/chengzhisu09-cloud/multiagent-codex\n  https://github.com/chengzhisu09-cloud/multiagent-agy\n  （后两个分别以 Codex / Antigravity 为主持）\n- 顺带管的两件事：AI 说改好了但实际没动会被指出来；绕着同一件事打转会被掐断\n\n## 风格正反例\n\n好：多个 AI 一起干活，麻烦的往往不是各自能力，而是互相看不见对方。\n坏：本系统通过创新的多智能体协同架构，有效解决了异构模型间的信息孤岛问题。\n\n## 时间 5 分钟\n只写 DESCRIPTION.md，不要动其他文件。写完贴一下全文。"
  },
  {
    "round": 59,
    "id": "msg_8b142412",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_lead",
      "agt_codex"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "检验项目目前进度"
  },
  {
    "round": 60,
    "id": "msg_d6601e0c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【重写 README · 只写文件，不改任何代码】\n\n## 背景\n\n`D:/work-0/vscode-mcp` 是个已开源的 VS Code 扩展（仓库 https://github.com/chengzhisu09-cloud/vscode-mcp）。\n现在的 `README.md` 有问题：19165 字符 / 405 行 / 零 LaTeX / 章节是「一、二、三…」的手册编号体，像技术文档不像给人看的介绍。\n\n## 你的交付\n\n写两个文件（**都不要覆盖原 README.md，我 review 后再替换**）：\n1. `D:/work-0/vscode-mcp/README.new.md` —— 新的介绍页，**≤ 200 行**\n2. `D:/work-0/vscode-mcp/docs/reference.md` —— 从原 README 搬过去的详细部分（工具参数细节、多根落地坑、版本变更、开发打包）\n\n## README.new.md 必须满足\n\n### 结构（按这个顺序）\n\n1. **一句话是什么**（≤ 3 行，不许出现「本系统」「赋能」「一站式」）\n2. **为什么需要它**（3-5 行，讲清没有它会怎样）\n3. **和运行会议室的对接**（这是重点，见下节）\n4. **跑起来**（4-6 条命令，实测可照抄）\n5. **10 个工具速查表**（一行一个，参数细节留给 reference.md）\n6. **安全边界**（4-5 条，短）\n7. **省 token 的四个档**（带 LaTeX 公式）\n8. **链接**：`docs/reference.md` / `docs/routing.md` / `LICENSE`\n\n### LaTeX 硬要求（至少 3 处，必须真写）\n\n用在下面这几个点上（数值都是实测的，直接用）：\n\n- **token 估算公式**（块级）：\n  `$$\\text{tokens} \\approx \\frac{N_{\\text{ascii}}}{4} + \\frac{N_{\\text{cjk}}}{1.5}$$`\n  说明：ASCII 每 4 字符 1 token，CJK 每 1.5 字符 1 token。\n- **省下来多少**（行内 + 块级）：读整个 22584 B 的文件要 18984 B 进上下文；只回 grep 命中行 ±2 行只要 83 B：\n  `$$\\frac{83}{18984} \\approx 0.44\\%\\quad\\text{（省 } 99.6\\%\\text{）}$$`\n- **多 agent 并发写**（行内）：没有桥时是各自落盘 `\\rightarrow` 互相覆盖；有桥时是同一份 `WorkspaceEdit` 队列 `\\rightarrow` 可撤销、可串行。\n\n公式后面必须有一句大白话解释它在说什么，别让公式裸奔。\n\n### 和运行会议室的对接（必须写，单独一节）\n\n`vscode-mcp` 和多 Agent 运行会议室（dsh-multiagent）是配套的：\n\n- **运行会议室是什么**：让不同厂商的 AI（agy / Codex / 各家 API）坐在同一张桌上讨论同一个任务，主持位可切换，成员按 role 拿不同上下文。\n- **问题**：会议室里的 agent 各自用 CLI 改文件，会出事 —— 看不见别人未保存的内容、改动互相覆盖、改错了没法撤回。\n- **桥的作用**：把 VS Code 编辑器本身开成一个本地服务。所有 agent 读写的是**同一份编辑器状态**，改动走 `WorkspaceEdit` 进同一个撤销栈，谁改了什么在 `.vscode-mcp.log` 里能查。\n- **分工**：会议室管「谁来说、说什么」；桥管「谁能改、改哪、能不能回退」。\n\n这一节要写 8-12 行，讲清「为什么两个项目要一起用」，不要写成安装步骤。\n\n### 风格\n\n- **像人话**。工程师跟同行介绍自己做的东西那种口气。\n- **不要手册体**。不要「一、二、三」，用正常的 `##` 短标题。\n- 少用表格（速查表除外）。\n- 不要重复解释同一件事。\n- 中文为主，代码/参数名保留英文。\n\n### 正反例\n\n好：把 VS Code 的编辑器开成一个本地服务，让一堆 AI 能同时读写同一份代码，还不打架。\n坏：本系统通过创新的多智能体协同架构，有效解决了异构模型间的信息孤岛问题。\n\n好：查一个词，回 500 条命中要 25 KB 进上下文。只让你看文件列表，95 B。\n坏：我们深度优化了检索链路，显著降低了上下文开销。\n\n## 事实（只能用这些，不要编）\n\n**定位**：把 VS Code 编辑器能力开成本地 HTTP 服务，供多智能体调用。\n**技术**：纯 JavaScript，无构建、无 TypeScript，MIT。\n**监听**：只绑 `127.0.0.1`（随机端口），只接受 `POST /call`，只认 `x-token`（`crypto.randomBytes(16)`，`timingSafeEqual` 比较）。\n**凭据**：扩展激活后在每个根写一份 `.vscode-mcp.json`（含 port/token/roots），每次启动都会换端口换 token，接入方读文件不要硬编码。\n\n**10 个工具**（名称 + 一句作用）：\n| 工具 | 作用 |\n|---|---|\n| `ping` | 探活，回版本和端口 |\n| `roots` | 列出多根工作区的所有根，无效根也列出来 |\n| `stats` | 桥自己的账本：调用数、字节数、估算 token |\n| `read_file` | 读文件，支持行区间 / 选区 / 从 grep 落盘回读 |\n| `list_files` | 按 glob 列文件 |\n| `grep` | 正则搜索，可落盘 / 只回文件列表 |\n| `diagnostics` | 拿 VS Code 语言服务（Pylance/TS）的真实报错 |\n| `apply_patch` | 用 WorkspaceEdit 改文件，进撤销栈；`dryRun` 只看不改 |\n| `open_diff` | 用 vscode.diff 打开改动前后对比，不落盘 |\n| `set_selection` | 把某段代码选中，让人看见你要改哪 |\n| `run_task` | 只跑 `.vscode/tasks.json` 里已声明的任务，不执行任意 shell |\n（注意：这是 11 行，实际工具是 10 个 + ping，你按实际写）\n\n**省 token 的四个档**（都是实测数字）：\n- `dryRun`：先看清再改。两步法 232 B → 一步 215 B\n- `fromGrep`：只回命中行 ±2 行。读整文件 18984 B → 83 B（省 99.6%）\n- `filesOnly`：只定位文件不回内容。600 命中取 500，25176 B → 95 B（省 99.6%）\n- `edits`：一次改多处。单区间 3 次 352 B → 一次 289 B（省 17.9%）\n\n**安全边界**：\n- 路径必须在工作区根内，拒绝绝对路径和 `..`\n- 不实现任意 shell；唯一可执行的是 `.vscode/tasks.json` 里声明的任务\n- 每次调用（含失败）写 `.vscode-mcp.log` 一行 JSON\n- `.vscode-mcp-eng-log.jsonl` 只写工作区根，不写 token、不写正文\n\n**多根工作区（0.3.0）**：坏根不再拖死整桥。fs 上已不存在的根会标 `exists:false`、`port:0`，桥跳过它们继续工作。\n\n**接入方式**（三家都行，细节见 reference.md）：agy（`agy mcp add`）/ codex（`~/.codex/config.toml`）/ DSH（MCP 配置面板）。\n\n**版本**：0.4.0。要求 VS Code `^1.90.0`。\n\n## 时间\n\n20 分钟。只写这两个 md 文件，不要动 extension.js / mcp-bridge.mjs / package.json。\n写完后贴一下 README.new.md 的行数和前 40 行。"
  },
  {
    "round": 61,
    "id": "msg_1e3bed82",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_a754b92e"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【重写 README · 只写文件，不改任何代码】\n\n## 背景\n\n`D:/work-0/vscode-mcp` 是个已开源的 VS Code 扩展（仓库 https://github.com/chengzhisu09-cloud/vscode-mcp）。\n现在的 `README.md` 有问题：19165 字符 / 405 行 / 零 LaTeX / 章节是「一、二、三…」的手册编号体，像技术文档不像给人看的介绍。\n\n## 你的交付\n\n写两个文件（**都不要覆盖原 README.md，我 review 后再替换**）：\n1. `D:/work-0/vscode-mcp/README.new.md` —— 新的介绍页，**≤ 200 行**\n2. `D:/work-0/vscode-mcp/docs/reference.md` —— 从原 README 搬过去的详细部分（工具参数细节、多根落地坑、版本变更、开发打包）\n\n## README.new.md 必须满足\n\n### 结构（按这个顺序）\n\n1. **一句话是什么**（≤ 3 行，不许出现「本系统」「赋能」「一站式」）\n2. **为什么需要它**（3-5 行，讲清没有它会怎样）\n3. **和作战会议室的对接**（这是重点，见下节）\n4. **跑起来**（4-6 条命令，实测可照抄）\n5. **10 个工具速查表**（一行一个，参数细节留给 reference.md）\n6. **安全边界**（4-5 条，短）\n7. **省 token 的四个档**（带 LaTeX 公式）\n8. **链接**：`docs/reference.md` / `docs/routing.md` / `LICENSE`\n\n### LaTeX 硬要求（至少 3 处，必须真写）\n\n用在下面这几个点上（数值都是实测的，直接用）：\n\n- **token 估算公式**（块级）：\n  `$$\\text{tokens} \\approx \\frac{N_{\\text{ascii}}}{4} + \\frac{N_{\\text{cjk}}}{1.5}$$`\n  说明：ASCII 每 4 字符 1 token，CJK 每 1.5 字符 1 token。\n- **省下来多少**（行内 + 块级）：读整个 22584 B 的文件要 18984 B 进上下文；只回 grep 命中行 ±2 行只要 83 B：\n  `$$\\frac{83}{18984} \\approx 0.44\\%\\quad\\text{（省 } 99.6\\%\\text{）}$$`\n- **多 agent 并发写**（行内）：没有桥时是各自落盘 `\\rightarrow` 互相覆盖；有桥时是同一份 `WorkspaceEdit` 队列 `\\rightarrow` 可撤销、可串行。\n\n公式后面必须有一句大白话解释它在说什么，别让公式裸奔。\n\n### 和作战会议室的对接（必须写，单独一节）\n\n`vscode-mcp` 和多 Agent 作战会议室（dsh-multiagent）是配套的：\n\n- **作战会议室是什么**：让不同厂商的 AI（agy / Codex / 各家 API）坐在同一张桌上讨论同一个任务，主持位可切换，成员按 role 拿不同上下文。\n- **问题**：会议室里的 agent 各自用 CLI 改文件，会出事 —— 看不见别人未保存的内容、改动互相覆盖、改错了没法撤回。\n- **桥的作用**：把 VS Code 编辑器本身开成一个本地服务。所有 agent 读写的是**同一份编辑器状态**，改动走 `WorkspaceEdit` 进同一个撤销栈，谁改了什么在 `.vscode-mcp.log` 里能查。\n- **分工**：会议室管「谁来说、说什么」；桥管「谁能改、改哪、能不能回退」。\n\n这一节要写 8-12 行，讲清「为什么两个项目要一起用」，不要写成安装步骤。\n\n### 风格\n\n- **像人话**。工程师跟同行介绍自己做的东西那种口气。\n- **不要手册体**。不要「一、二、三」，用正常的 `##` 短标题。\n- 少用表格（速查表除外）。\n- 不要重复解释同一件事。\n- 中文为主，代码/参数名保留英文。\n\n### 正反例\n\n好：把 VS Code 的编辑器开成一个本地服务，让一堆 AI 能同时读写同一份代码，还不打架。\n坏：本系统通过创新的多智能体协同架构，有效解决了异构模型间的信息孤岛问题。\n\n好：查一个词，回 500 条命中要 25 KB 进上下文。只让你看文件列表，95 B。\n坏：我们深度优化了检索链路，显著降低了上下文开销。\n\n## 事实（只能用这些，不要编）\n\n**定位**：把 VS Code 编辑器能力开成本地 HTTP 服务，供多智能体调用。\n**技术**：纯 JavaScript，无构建、无 TypeScript，MIT。\n**监听**：只绑 `127.0.0.1`（随机端口），只接受 `POST /call`，只认 `x-token`（`crypto.randomBytes(16)`，`timingSafeEqual` 比较）。\n**凭据**：扩展激活后在每个根写一份 `.vscode-mcp.json`（含 port/token/roots），每次启动都会换端口换 token，接入方读文件不要硬编码。\n\n**10 个工具**（名称 + 一句作用）：\n| 工具 | 作用 |\n|---|---|\n| `ping` | 探活，回版本和端口 |\n| `roots` | 列出多根工作区的所有根，无效根也列出来 |\n| `stats` | 桥自己的账本：调用数、字节数、估算 token |\n| `read_file` | 读文件，支持行区间 / 选区 / 从 grep 落盘回读 |\n| `list_files` | 按 glob 列文件 |\n| `grep` | 正则搜索，可落盘 / 只回文件列表 |\n| `diagnostics` | 拿 VS Code 语言服务（Pylance/TS）的真实报错 |\n| `apply_patch` | 用 WorkspaceEdit 改文件，进撤销栈；`dryRun` 只看不改 |\n| `open_diff` | 用 vscode.diff 打开改动前后对比，不落盘 |\n| `set_selection` | 把某段代码选中，让人看见你要改哪 |\n| `run_task` | 只跑 `.vscode/tasks.json` 里已声明的任务，不执行任意 shell |\n（注意：这是 11 行，实际工具是 10 个 + ping，你按实际写）\n\n**省 token 的四个档**（都是实测数字）：\n- `dryRun`：先看清再改。两步法 232 B → 一步 215 B\n- `fromGrep`：只回命中行 ±2 行。读整文件 18984 B → 83 B（省 99.6%）\n- `filesOnly`：只定位文件不回内容。600 命中取 500，25176 B → 95 B（省 99.6%）\n- `edits`：一次改多处。单区间 3 次 352 B → 一次 289 B（省 17.9%）\n\n**安全边界**：\n- 路径必须在工作区根内，拒绝绝对路径和 `..`\n- 不实现任意 shell；唯一可执行的是 `.vscode/tasks.json` 里声明的任务\n- 每次调用（含失败）写 `.vscode-mcp.log` 一行 JSON\n- `.vscode-mcp-eng-log.jsonl` 只写工作区根，不写 token、不写正文\n\n**多根工作区（0.3.0）**：坏根不再拖死整桥。fs 上已不存在的根会标 `exists:false`、`port:0`，桥跳过它们继续工作。\n\n**接入方式**（三家都行，细节见 reference.md）：agy（`agy mcp add`）/ codex（`~/.codex/config.toml`）/ DSH（MCP 配置面板）。\n\n**版本**：0.4.0。要求 VS Code `^1.90.0`。\n\n## 时间\n\n20 分钟。只写这两个 md 文件，不要动 extension.js / mcp-bridge.mjs / package.json。\n写完后贴一下 README.new.md 的行数和前 40 行。"
  },
  {
    "round": 62,
    "id": "msg_00e3cf4e",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_kimi"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "【写一个 README · 只要文本，不要写文件】\n\n## 你要做什么\n\n给一个已开源的 VS Code 扩展写介绍页（README.md）。**直接在回复里输出完整 Markdown 正文**，用 ```markdown 包裹。不要写文件，不要解释你做了什么。\n\n## 这个项目是什么\n\n把 VS Code 的编辑器能力开成本地 HTTP 服务，让多个 AI agent 能同时读写同一份代码而不打架。纯 JavaScript，MIT。\n\n## 硬要求\n\n1. **≤ 180 行**。\n2. **像人话**。工程师跟同行介绍自己做的东西那种口气。禁止「本系统」「赋能」「一站式」「开箱即用」「无缝」「深度整合」。\n3. **不要手册体**。不要「一、二、三」编号章节，用正常的 `##` 短标题。\n4. **必须含至少 3 处真 LaTeX**：\n   - 块级公式：token 估算 `$$\\text{tokens} \\approx \\frac{N_{\\text{ascii}}}{4} + \\frac{N_{\\text{cjk}}}{1.5}$$`\n   - 块级公式：省 token 比例 `$$\\frac{83}{18984} \\approx 0.44\\%\\quad\\text{（省 }99.6\\%\\text{）}$$`\n   - 行内：多 agent 并发写 `各自落盘 $\\rightarrow$ 互相覆盖` 对比 `同一份 WorkspaceEdit 队列 $\\rightarrow$ 可撤销`\n   每个公式后面跟一句大白话解释，别让公式裸奔。\n5. **必须有一节讲和「多 Agent 作战会议室」的对接**（8-12 行）。\n\n## 结构（按这个顺序）\n\n1. 一句话说清是什么（≤3 行）\n2. 为什么需要它（3-5 行：没有它会怎样）\n3. 和作战会议室的对接（重点，见下）\n4. 跑起来（4-6 条命令）\n5. 工具速查表（11 行表：10 个工具 + ping）\n6. 安全边界（4-5 条）\n7. 省 token 的四个档（带 LaTeX 和实测数字）\n8. 链接：docs/reference.md / docs/routing.md / LICENSE\n\n## 和作战会议室的对接（这一节怎么写）\n\n作战会议室（dsh-multiagent）是让不同厂商的 AI（agy / Codex / 各家 API）坐在同一张桌上讨论同一个任务，主持位可切换，成员按 role 拿不同上下文。\n\n问题：会议室里的 agent 各自用 CLI 改文件会出事 —— 看不见别人未保存的内容、改动互相覆盖、改错了没法撤回。\n\n桥的作用：把 VS Code 编辑器本身开成本地服务。所有 agent 读写的是同一份编辑器状态，改动走 WorkspaceEdit 进同一个撤销栈，谁改了什么在 .vscode-mcp.log 里能查。\n\n分工：会议室管「谁来说、说什么」；桥管「谁能改、改哪、能不能回退」。\n\n（这一节要讲「为什么两个项目要一起用」，不要写成安装步骤）\n\n## 事实（只能用这些，不许编）\n\n- 名字 vscode-mcp，版本 0.4.0，要求 VS Code ^1.90.0，MIT\n- 只绑 127.0.0.1 随机端口，只接受 POST /call，只认 x-token（crypto.randomBytes(16) + timingSafeEqual）\n- 扩展激活后在每个根写 .vscode-mcp.json（含 port/token/roots），每次启动换端口换 token，接入方读文件不要硬编码\n\n**11 个工具**：\n| 工具 | 作用 |\n|---|---|\n| ping | 探活，回版本和端口 |\n| roots | 列出多根工作区所有根，无效根也列出 |\n| stats | 桥自己的账本：调用数、字节数、估算 token |\n| read_file | 读文件，支持行区间 / 选区 / 从 grep 落盘回读 |\n| list_files | 按 glob 列文件 |\n| grep | 正则搜索，可落盘 / 只回文件列表 |\n| diagnostics | 拿 VS Code 语言服务（Pylance/TS）的真实报错 |\n| apply_patch | 用 WorkspaceEdit 改文件进撤销栈；dryRun 只看不改 |\n| open_diff | 用 vscode.diff 开改动前后对比，不落盘 |\n| set_selection | 把某段代码选中，让人看见你要改哪 |\n| run_task | 只跑 .vscode/tasks.json 里已声明的任务，不执行任意 shell |\n\n**省 token 四个档（实测）**：\n- dryRun：先看清再改，两步 232 B → 一步 215 B\n- fromGrep：只回命中行 ±2 行，读整文件 18984 B → 83 B（省 99.6%）\n- filesOnly：只定位文件不回内容，600 命中取 500，25176 B → 95 B（省 99.6%）\n- edits：一次改多处，单区间 3 次 352 B → 一次 289 B（省 17.9%）\n\n**安全边界**：\n- 路径必须在工作区根内，拒绝绝对路径和 ..\n- 不实现任意 shell；唯一可执行的是 .vscode/tasks.json 里声明的任务\n- 每次调用（含失败）写 .vscode-mcp.log 一行 JSON\n- .vscode-mcp-eng-log.jsonl 只写工作区根，不写 token、不写正文\n\n**多根（0.3.0）**：坏根不再拖死整桥，已不存在的根标 exists:false / port:0，桥跳过继续。\n\n**接入**：agy（agy mcp add）/ codex（~/.codex/config.toml）/ DSH（MCP 配置面板），细节在 reference.md。\n\n## 正反例\n\n好：把 VS Code 的编辑器开成一个本地服务，让一堆 AI 能同时读写同一份代码，还不打架。\n坏：本系统通过创新的多智能体协同架构，有效解决了异构模型间的信息孤岛问题。\n\n好：查一个词，回 500 条命中要 25 KB 进上下文。只让你看文件列表，95 B。\n坏：我们深度优化了检索链路，显著降低了上下文开销。\n\n## 输出格式\n\n只输出 ```markdown 到 ``` 之间的完整 README 正文。前后不要加任何说明。"
  },
  {
    "round": 63,
    "id": "msg_d4900e9c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 64,
    "id": "msg_a9545cb0",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_codex"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 65,
    "id": "msg_128bf119",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_lead"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 66,
    "id": "msg_78368f5d",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_gemini"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 67,
    "id": "msg_404ce91c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_qwen"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 68,
    "id": "msg_b48ecf8f",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_glm"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 69,
    "id": "msg_b2df10a4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_kimi"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 70,
    "id": "msg_abc383fb",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_gemini"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "探针测试。只回四个大写字母：PONG。不要解释、不要写文件、不要调用任何工具。"
  },
  {
    "round": 71,
    "id": "msg_355e679b",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【结构性改造 · agent.status 从「存盘+手工同步」改成「拆分 adminStatus + 派生 status」】\n\n## 背景\n\n`D:/work-0/dsh-multiagent` 是多 agent 协作插件。`agent.status` 一个字段装了两种语义，刚打过补丁止血，现在要把病根去掉。\n\n### 现在的病根\n\n| 取值 | 谁定 | 变化频率 | 该不该存盘 |\n|---|---|---|---|\n| `idle` / `running` | 由 `runs` 数组决定 | 秒级 | **不该**（派生） |\n| `offline` / `disabled` / `archived` | 人手动设 | 月级 | **必须**（事实） |\n\n后果：任何\"同步 status\"的代码都要同时处理两套语义，必然出错。实际情况就是 18 个成员里 5 个永久卡在 running。\n\n### 已打的补丁（你会看到这些 MARK）\n\n- `MARK:agent-status-derived`（两处）：dispatchTask 不设 status；finishRun 用 isActiveRun 写 status\n- `MARK:agent-status-heal`：ensureExtras 里 load 时对账，把假 running 改回 idle\n- `MARK:queued-stale-ttl`：isActiveRun 定义 —— running 算活跃，queued 只在 30 分钟内算\n\n补丁本身是对的，但仍是「手工维护一致性」。本次任务是把手工同步彻底去掉。\n\n## 目标\n\n1. 新增 `adminStatus` 字段（**存盘**，只放人工状态）\n2. `status` 改成派生值，**不存盘**，只在出口计算\n3. 删掉所有 `a.status = ...` 赋值和 ensureExtras 里的自愈\n4. **对外契约不能变**：`GET /api/state` 和 `GET /api/room` 返回的 `agents[].status` 必须还在，取值也对\n\n## 具体改动（5 步）\n\n### 1. 新增常量与派生函数\n\n位置：`lib/store.js`，紧跟现有 `isActiveRun` 定义之后（搜 `MARK:queued-stale-ttl`）\n\n```js\n// MARK:agent-admin-status — 一个字段混两种语义是死锁的根源：\n//   idle/running 由 runs 决定（秒级变化，天然是派生）\n//   offline/disabled/archived 是人手动设的（月级，必须存盘）\n// 现在拆开：adminStatus 存盘只放人工态；status 不存盘，出口处按 runs 算。\nconst ADMIN_STATUSES = ['active', 'offline', 'disabled', 'archived'];\nconst deriveAgentStatus = (s, a) => {\n  if (!a) return 'idle';\n  const admin = ADMIN_STATUSES.includes(a.adminStatus)\n    ? a.adminStatus\n    : (ADMIN_STATUSES.includes(a.status) && a.status !== 'active' ? a.status : 'active');\n  if (admin !== 'active') return admin;\n  const busy = (s.runs || []).some((r) => r.agentId === a.id && isActiveRun(r));\n  return busy ? 'running' : 'idle';\n};\n```\n\n### 2. 删掉 finishRun 里的 status 写入\n\n搜 `MARK:agent-status-derived` 的**第二处**（在 finishRun 里，约 L927），整段删掉：\n\n```js\nconst a = find(s.agents, r.agentId);\n// MARK:agent-status-derived — ...（整段注释）\nif (a && a.status !== 'offline' && a.status !== 'disabled' && a.status !== 'archived') {\n  const hasOtherActive = ...;\n  a.status = hasOtherActive ? 'running' : 'idle';\n  a.updatedAt = now();\n}\n```\n\n删完 finishRun 里不该再引用 `s.agents`。\n\n### 3. 删掉 ensureExtras 里的自愈\n\n搜 `MARK:agent-status-heal`，整段删掉（用第 4 步的迁移替代）。\n\n### 4. ensureExtras 加迁移（一次性，幂等）\n\n```js\n// MARK:agent-admin-status — 把人工态从 status 搬到 adminStatus，然后删掉 status。\n// 幂等：已有 adminStatus 的不重复搬；status 一律删除（它现在是算出来的）。\nfor (const ag of s.agents || []) {\n  if (ag.adminStatus === undefined) {\n    ag.adminStatus = ['offline', 'disabled', 'archived'].includes(ag.status) ? ag.status : 'active';\n    changed = true;\n  }\n  if (ag.status !== undefined) { delete ag.status; changed = true; }\n}\n```\n\n### 5. 出口注入（**关键，5 个出口一个都不能漏**）\n\n**a) `summary()`** 约 L1073：\n```js\nagents: s.agents.map((a) => ({ ...a, status: deriveAgentStatus(s, a) })),\n```\n\n**b) `roomSnapshot()`** 约 L1088 的 members 和 L1091 的 agents：\n```js\nmembers: room.memberAgentIds\n  .map((id) => s.agents.find((a) => a.id === id))\n  .filter(Boolean)\n  .map((a) => ({ ...a, status: deriveAgentStatus(s, a) })),\n...\nagents: s.agents.map((a) => ({ ...a, status: deriveAgentStatus(s, a) })),\n```\n\n**c) `dispatchTask()`** 约 L907 的返回值：\n```js\nreturn { task: t, agent: { ...a, status: deriveAgentStatus(s, a) }, project: p, run, prompt };\n```\n\n**d) `upsertAgent()`** 建成员约 L837：把 `status: 'idle'` 改成 `adminStatus: 'active'`；\n并在 `a.updatedAt = now();` 之前加：\n```js\nif (input.adminStatus !== undefined && ADMIN_STATUSES.includes(input.adminStatus)) {\n  a.adminStatus = input.adminStatus;\n}\n```\n\n**e) `index.js`** 约 L701（`/api/room`）和 L932（MCP tool list）—— 如果直接透传 store 输出就不用改；自己拼的要同样注入。\n\n## 验收标准（全过才算完）\n\n1. `node --check lib/store.js` 通过（三仓库）\n2. `node --test test/store.test.mjs` 全过（三仓库，现有 18 条 + 新增）\n3. **新增 1 条测试**，断言：\n   - 新建 agent 后 `state.json` 里**没有** `status` 字段，只有 `adminStatus`\n   - dispatch + finishRun 后，`store.summary()` 返回的 `agent.status` 能正确在 idle/running 之间切换\n   - 手动设 `adminStatus='offline'` 后，即使有活跃 run，summary 返回的 status 也是 `'offline'`（人工态优先）\n4. 用真实 `~/.dsh/multiagent/state.json` 验证：agents 里没有 status 字段（只读，不要写这个文件）\n\n## 三仓库同步\n\n先改主仓 `D:/work-0/dsh-multiagent`，通过验收后同步到：\n- `D:/work-0/multiagent-codex/lib/store.js` + `test/store.test.mjs`\n- `D:/work-0/multiagent-agy/lib/store.js` + `test/store.test.mjs`\n\n**⚠ 这两个变体的差异在 `hostAgentId` / `autoMemberIds` / `memberAgentIds` 的默认值（agt_codex / agt_antigravity 而非 agt_lead）。不要整个文件覆盖，只改本次涉及的部分，否则会把变体差异冲掉。**\n\n## 纪律\n\n- 改前先跑一遍 `node --check` 和测试，记录基线（现在应该是 18/18）\n- 改完必须跑测试并贴输出\n- **不要动** `providers.js` / `ui-client.js`（它们不读 status 的派生态）\n- **不要改** API 路径和响应结构，只改 status 的来源\n- 报告里贴：改动文件、行号区间、测试输出\n\n时间：30 分钟。"
  },
  {
    "round": 72,
    "id": "msg_80cb22f4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【结构性分析 · 只读，不改任何文件】\n\n## 你的任务\n\n对 `D:/work-0/dsh-multiagent` 做一次结构性审查：**查错、找冗余、能剪的剪**。\n**本轮只出报告，不改代码** —— 我审核后再决定改哪些。\n\n## 这个项目是什么\n\n多 agent 运行会议室（DSH 插件）。核心是让不同厂商的 AI 在同一张桌上讨论，\n有主持位切换、环形轮转、按 role 召回历史、假跑审计、死循环熔断。\n\n## 刚做完的改动（不要当问题报）\n\n1. `agent.status` 拆成：\n   - `adminStatus`（存盘，只放 active/offline/disabled/archived 人工态）\n   - `status`（不存盘，出口用 `deriveAgentStatus(s, a)` 现算）\n   搜 `MARK:agent-admin-status`\n2. 成员卡片加了 adminStatus 手动开关，搜 `MARK:admin-status-ui`\n3. `isActiveRun()`：running 算活跃，queued 只在 30 分钟内算，搜 `MARK:queued-stale-ttl`\n\n这些是**有意为之的设计**，不是缺陷。\n\n## 要你查的四类\n\n### A. 真 bug（最高优先级）\n\n找会导致错误行为的问题。重点看这些方向：\n\n- **状态机不一致**：还有没有别的地方在手工维护本该派生的状态\n- **异常路径**：try/catch 里漏掉的清理、Promise.all 里一个失败带走全部、超时没兜底\n- **并发/重入**：串行锁是 `activeOrch`（搜 `MARK:parallel-lock`），看看有没有绕开它的路径\n- **边界**：空数组、undefined、正则贪婪、路径越界\n- **契约漂移**：同一个字段在不同函数里语义不一致\n\n**每条 bug 必须给**：文件:行号、触发条件、实际行为 vs 期望行为、严重程度（高/中/低）\n\n### B. 死代码与冗余（剪枝候选）\n\n- 没有任何调用方的函数 / 没有被读的字段\n- 注释里写着\"已废弃/暂时保留\"的\n- 两份做同样事的代码（可以合并）\n- 只在老版本用、现在走不到的兼容分支\n\n**每条必须给**：文件:行号、为什么判断它是死代码（我验证时要能复核）\n\n### C. 结构可以更清晰的地方\n\n不是 bug，但让后来人容易写错的设计。比如：\n\n- 一个函数干太多事（超过 80 行、参数超过 6 个）\n- 语义混杂的字段（刚修完 status 就是这类）\n- 隐式约定（靠调用顺序、靠全局变量）\n\n**每条给**：现状、为什么容易出错、建议怎么拆\n\n### D. 测试覆盖缺口\n\n现有 19 条测试（`test/store.test.mjs`）覆盖了什么、漏了什么。\n特别是刚改的 adminStatus 相关：有没有断言没覆盖到的分支。\n\n## 输出格式\n\n用这个结构，每条都要能定位：\n\n```\n## A. 真 bug（N 条）\n\n### A1. [高] 标题\n- 位置：lib/store.js:1234\n- 触发：...\n- 实际：...\n- 期望：...\n- 建议：...\n\n## B. 剪枝候选（N 条）\n...\n\n## C. 结构优化（N 条）\n...\n\n## D. 测试缺口（N 条）\n...\n\n## 总结\n最该先做的 3 件事，按性价比排序\n```\n\n## 纪律\n\n- **不要改任何文件**（本轮只读）\n- 不要提\"建议加单元测试\"这种空话，要指着具体哪个分支没测\n- 不确定的标成\"待确认\"，不要猜\n- 报告控制在 150 行内，宁少勿滥\n\n时间：25 分钟。"
  },
  {
    "round": 73,
    "id": "msg_8491e117",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【全盘修复 · 一次做完，不要分批、不要只出方案】\n\n## 背景\n\n`D:/work-0/dsh-multiagent`（多 agent 运行会议室，DSH 插件）。\n上一轮做过一次结构性审查，出了 6 bug + 6 剪枝 + 3 结构 + 4 测试缺口。\n**其中 A1 / A6 / D1 已经修完并推送**（commit 9e031ac），其余全部交给你，一次做完。\n\n## 已修，不要重做\n\n- **A1**：adminStatus 三处派活入口拦截（dispatchTask 抛错 / orchestrate 跳过 / buildAndStart 跳过）+ UI 停用态不勾选。搜 `MARK:agent-admin-guard`\n- **A6**：`counts.running` 改用 `isActiveRun`（不再把僵尸 queued 算进去）\n- **D1**：单测 19→20\n\n当前基线：三仓库 `node --check` 全过、单测 20/20。\n\n---\n\n# 要你做的（全部，一个不落）\n\n## A2 [高] /api/room/orchestrate/stop 竞态\n\n- **位置**：`lib/index.js:522-535`、`726-731`、`781-786`\n- **触发**：串行或并行 `/api/room/send` 运行时点「停止」\n- **实际**：`L529` 先 `killAllActive()` 再 `await store.setRoomRun({ status: 'stopping' })`。若子进程秒退使后台 `finally` 先跑完 `roomSnapshot()`，随后 `L530` 才把 `room.orch.status` 写成 `stopping` → `room.orch` 永久卡在 `stopping`。另外无 `id` 的 `setRoomRun` 会覆盖上一场已完成 `orchestrate` 的历史状态。\n- **改法**：仅当 `activeOrch && !String(activeOrch).startsWith('parallel:')` 时写 `setRoomRun({ id: activeOrch, status: 'stopping' })`，**且置于 `killAllActive()` 之前**。\n- **验收**：串行/并行点停止后，`room.orch` 不应被改成 `stopping`；真正 orchestrate 模式点停止时应能正确置 `stopping` 且不会卡死。\n\n## A3 [中] 假跑审计被静默跳过\n\n- **位置**：`lib/providers.js:651`\n- **触发**：「全部项目」视图（`projectPath === ''`）下调用带 `provider.workdir`（如 agy）的 agent，其声称已修改文件但工作区指纹未变\n- **实际**：`index.js:135,204` 已对 `workdir`/`addDirs` 算出 `beforeFingerprint`/`afterFingerprint`，但 `L651` 多写了 `projectPath &&`，导致直接跳过校验\n- **改法**：删掉 `L651` 的 `projectPath &&`，改成只要 `beforeFingerprint && afterFingerprint` 非空就比对\n- **验收**：`projectPath` 为空但指纹存在时，`claim_without_diff` 仍能触发\n\n## A4 [中] /api/room/reply 先落盘提案再校验\n\n- **位置**：`lib/index.js:468-476`（对比 `993-997`）\n- **触发**：`/api/room/reply` 的 `body.text` 含 `[[PROPOSAL]]` 但缺 `body.agentId`\n- **实际**：`L472` 先把提案写入 `state.json`，随后 `L475` 的 `replyToAgent` 抛 `agentId is required` 返回 400，留下孤儿提案。且 MCP 工具 `multiagent_room_reply`（L993）完全不提取 `proposals`/`mentions`，与 HTTP 路由行为分裂\n- **改法**：先校验参数、`replyToAgent` 成功后再 `createProposal`；抽出共享 `handleRoomReply()` 供 HTTP 和 MCP 工具共用\n- **验收**：缺 agentId 时不应产生任何提案；两条入口行为一致\n\n## A5 [中] focusout 吞掉待执行的全量重绘\n\n- **位置**：`lib/ui-client.js:1303-1306`、`2236`\n- **触发**：焦点在输入框内时触发了 `refresh(false)`（标记 `pendingFull = true`），随后输入框失焦\n- **实际**：`L2236` 写死 `refresh(true)` 且未消费/清零 `pendingFull`，全量重绘被降级为只更新 `.room-log` 的局部刷新（顶栏工程/成员变更不会重绘）\n- **改法**：与 `L1311-1316` 一致，按 `pendingFull` 决定 `refresh(!nextFull)` 并复位 `pendingFull`；抽出 `flushPendingRefresh()` 供 `finally` 与 `focusout` 共用\n\n## B 类：剪枝（6 条，全部做）\n\n1. **`resetDshLead` 零调用**：`lib/dsh-lead.js:198-205` —— 全仓仅此 1 处定义、0 调用方。删掉。\n2. **两处不可达/被覆盖的迁移分支**：\n   - `lib/store.js:268`：`kimi maxTokens===800 -> 1000` 紧接着被 `L274-280` 的 `< 2000 -> 2400` 覆盖 → 删前者\n   - `lib/store.js:388`：`!ag.timeoutMs -> 300000` 已被上方 `L370-378` 的 `< 900000 -> 900000` 处理，永不可达 → 删\n3. **前端已失效的隐藏触发器 DOM 与绑定**：`lib/ui-client.js:268`、`L1636-1641`、`L1783-1786`\n   - `.trigger-hold` 里的 `#room-summary`/`#room-send`/`#room-auto`/`#room-stop` 原本给轮盘 `.click()` 用\n   - 但 `L2170,2186-2192` 已改为直接调用闭包函数，全仓无任何 `.click()` 引用 → 删 DOM + 绑定\n4. **只写不读的 localStorage 键**：`lib/ui-client.js:1898` —— `localStorage.setItem('dsh_multiagent_projectId', newId)` 全仓 0 读取方。**二选一**：补启动恢复逻辑（更好），或删掉。你判断哪个对。\n5. **三处重复实现 provider 能力推断**：`lib/store.js:174-184`（`defaultCapabilitiesFor`）、`lib/providers.js:108-116`、`lib/providers.js:600-607`（`providerHasCap`）→ 统一复用 `store.js` 的或抽单一 helper\n6. **两处重复的 recalledText 格式化与多目录拼接**：\n   - `lib/providers.js:97-105` 与 `L195-203` 几乎逐字重复 → 合并\n   - `lib/index.js:135-137`、`L204-206`、`L211-214` 三次重复拼 `[project?.path, provider?.workdir, ...addDirs]` → 抽成一个函数\n   - `lib/index.js` `serial` 分支中 `buildAndStart` 往外层 `replies`/`startedList` push 但该分支从不读取（L667-668, L738）→ 确认后删\n\n## C 类：结构优化（3 条）\n\n### C1 [风险中等] index.js 路由 handler 揉五个锁\n\n- **现状**：单个 handler 跨 `L402-814`（412 行），同时维护 `serialBusy`、`activeOrch`（兼任 `orch_*` 与 `parallel:*` 两种语义）、`stopRequested`、`lockHeld`、`orchLockHeld` 五个状态变量\n- **风险**：新增路由或改停止逻辑极易漏释放锁或误判模式（A2 即由此产生）\n- **建议**：收敛为单一状态对象 `roomLock = { mode: 'idle'|'serial'|'parallel'|'orchestrate', id, stopRequested }`，并把 `/api/room/send` 的串行/并行执行体拆成独立函数\n- **要求**：**这项可以先做「抽出 roomLock 对象」这一半，把五变量统一**；整套 handler 拆分如果判断风险过大，出方案即可，但要在报告里说明理由\n\n### C2 store.js ensureExtras 堆积 244 行历史迁移\n\n- **现状**：`L255-499` 按时间顺序叠了十几段一次性迁移，互相覆盖（B2 即由此产生），没有显式 schema 版本号\n- **建议**：拆成「幂等结构兜底（字段类型/数组）」与「按 `state.schemaVersion` 顺序执行的一次性迁移列表」\n- **要求**：加 schemaVersion 字段，把现有迁移编号归位。**不要丢任何一条现有迁移**——每条都要有对应 test 或注释说明它解决什么\n\n### C3 providers.js runProvider 单函数 181 行\n\n- **现状**：`L368-549` 混装 Windows 注册表读取、PATH 去重、`gemini-web`/`agy`/`codex` 三套参数与输出解析、超时与死循环熔断\n- **建议**：把 `readWindowsEnvKeys()` 与三套方言的 `buildSpawnSpec()` / `parseCloseResult()` 拆成纯函数\n\n## D 类：补测试\n\n给以下每个改动补最少一条断言（能覆盖改动点即可，不要凑数）：\n- A2：停止后 `room.orch` 不被污染\n- A3：`projectPath` 为空但指纹存在时审计仍触发\n- A4：缺 agentId 不产生孤儿提案\n- B2：删掉的迁移分支不影响现有迁移结果\n- C2：schemaVersion 迁移幂等（跑两次结果一致）\n\n---\n\n# 硬约束\n\n1. **三仓库同步**：先改 `D:/work-0/dsh-multiagent`，全过后同步到 `multiagent-codex` 和 `multiagent-agy`\n   - ⚠ 变体差异在 `hostAgentId` / `autoMemberIds` / `memberAgentIds` 默认值（`agt_lead` / `agt_codex` / `agt_antigravity`），**不要整文件覆盖**\n2. **每改完一类就跑一次** `node --check` + `node --test test/store.test.mjs`，不要攒到最后\n3. **不要动**：`package.json` 版本号、API 路径、API 响应结构、`docs/`\n4. **不要 commit / push**（我会验完再提）\n5. 剪枝删代码前先 `grep` 确认真的零引用，**报告里贴 grep 结果**\n\n# 验收（我会亲自复核）\n\n- 三仓库 `node --check lib/*.js` 全过\n- 三仓库 `node --test test/store.test.mjs` 全过（20 + 新增）\n- 变体差异仍在\n- 报告里每一项都要给：**文件:行号区间 + 改了什么 + 为什么安全**\n\n# 报告中要包含\n\n1. 逐项完成情况（A2/A3/A4/A5/B1-B6/C1-C3）\n2. 每项的行号区间\n3. 测试输出（三仓库）\n4. C1 如果没做全，说明理由\n5. 你判断**有风险但不得不改**的地方，单独列出来\n\n时间：不设限，一次做完。"
  },
  {
    "round": 74,
    "id": "msg_d43f82d9",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "额度探针。只回两个字母：OK。不要解释。"
  },
  {
    "round": 75,
    "id": "msg_66b3377c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【全盘修复 · 一次做完，不要分批、不要只出方案】\n\n## 背景\n\n`D:/work-0/dsh-multiagent`（多 agent 运行会议室，DSH 插件）。\n上一轮做过一次结构性审查，出了 6 bug + 6 剪枝 + 3 结构 + 4 测试缺口。\n**其中 A1 / A6 / D1 已经修完并推送**（commit 9e031ac），其余全部交给你，一次做完。\n\n## 已修，不要重做\n\n- **A1**：adminStatus 三处派活入口拦截（dispatchTask 抛错 / orchestrate 跳过 / buildAndStart 跳过）+ UI 停用态不勾选。搜 `MARK:agent-admin-guard`\n- **A6**：`counts.running` 改用 `isActiveRun`（不再把僵尸 queued 算进去）\n- **D1**：单测 19→20\n\n当前基线：三仓库 `node --check` 全过、单测 20/20。\n\n---\n\n# 要你做的（全部，一个不落）\n\n## A2 [高] /api/room/orchestrate/stop 竞态\n\n- **位置**：`lib/index.js:522-535`、`726-731`、`781-786`\n- **触发**：串行或并行 `/api/room/send` 运行时点「停止」\n- **实际**：`L529` 先 `killAllActive()` 再 `await store.setRoomRun({ status: 'stopping' })`。若子进程秒退使后台 `finally` 先跑完 `roomSnapshot()`，随后 `L530` 才把 `room.orch.status` 写成 `stopping` → `room.orch` 永久卡在 `stopping`。另外无 `id` 的 `setRoomRun` 会覆盖上一场已完成 `orchestrate` 的历史状态。\n- **改法**：仅当 `activeOrch && !String(activeOrch).startsWith('parallel:')` 时写 `setRoomRun({ id: activeOrch, status: 'stopping' })`，**且置于 `killAllActive()` 之前**。\n- **验收**：串行/并行点停止后，`room.orch` 不应被改成 `stopping`；真正 orchestrate 模式点停止时应能正确置 `stopping` 且不会卡死。\n\n## A3 [中] 假跑审计被静默跳过\n\n- **位置**：`lib/providers.js:651`\n- **触发**：「全部项目」视图（`projectPath === ''`）下调用带 `provider.workdir`（如 agy）的 agent，其声称已修改文件但工作区指纹未变\n- **实际**：`index.js:135,204` 已对 `workdir`/`addDirs` 算出 `beforeFingerprint`/`afterFingerprint`，但 `L651` 多写了 `projectPath &&`，导致直接跳过校验\n- **改法**：删掉 `L651` 的 `projectPath &&`，改成只要 `beforeFingerprint && afterFingerprint` 非空就比对\n- **验收**：`projectPath` 为空但指纹存在时，`claim_without_diff` 仍能触发\n\n## A4 [中] /api/room/reply 先落盘提案再校验\n\n- **位置**：`lib/index.js:468-476`（对比 `993-997`）\n- **触发**：`/api/room/reply` 的 `body.text` 含 `[[PROPOSAL]]` 但缺 `body.agentId`\n- **实际**：`L472` 先把提案写入 `state.json`，随后 `L475` 的 `replyToAgent` 抛 `agentId is required` 返回 400，留下孤儿提案。且 MCP 工具 `multiagent_room_reply`（L993）完全不提取 `proposals`/`mentions`，与 HTTP 路由行为分裂\n- **改法**：先校验参数、`replyToAgent` 成功后再 `createProposal`；抽出共享 `handleRoomReply()` 供 HTTP 和 MCP 工具共用\n- **验收**：缺 agentId 时不应产生任何提案；两条入口行为一致\n\n## A5 [中] focusout 吞掉待执行的全量重绘\n\n- **位置**：`lib/ui-client.js:1303-1306`、`2236`\n- **触发**：焦点在输入框内时触发了 `refresh(false)`（标记 `pendingFull = true`），随后输入框失焦\n- **实际**：`L2236` 写死 `refresh(true)` 且未消费/清零 `pendingFull`，全量重绘被降级为只更新 `.room-log` 的局部刷新（顶栏工程/成员变更不会重绘）\n- **改法**：与 `L1311-1316` 一致，按 `pendingFull` 决定 `refresh(!nextFull)` 并复位 `pendingFull`；抽出 `flushPendingRefresh()` 供 `finally` 与 `focusout` 共用\n\n## B 类：剪枝（6 条，全部做）\n\n1. **`resetDshLead` 零调用**：`lib/dsh-lead.js:198-205` —— 全仓仅此 1 处定义、0 调用方。删掉。\n2. **两处不可达/被覆盖的迁移分支**：\n   - `lib/store.js:268`：`kimi maxTokens===800 -> 1000` 紧接着被 `L274-280` 的 `< 2000 -> 2400` 覆盖 → 删前者\n   - `lib/store.js:388`：`!ag.timeoutMs -> 300000` 已被上方 `L370-378` 的 `< 900000 -> 900000` 处理，永不可达 → 删\n3. **前端已失效的隐藏触发器 DOM 与绑定**：`lib/ui-client.js:268`、`L1636-1641`、`L1783-1786`\n   - `.trigger-hold` 里的 `#room-summary`/`#room-send`/`#room-auto`/`#room-stop` 原本给轮盘 `.click()` 用\n   - 但 `L2170,2186-2192` 已改为直接调用闭包函数，全仓无任何 `.click()` 引用 → 删 DOM + 绑定\n4. **只写不读的 localStorage 键**：`lib/ui-client.js:1898` —— `localStorage.setItem('dsh_multiagent_projectId', newId)` 全仓 0 读取方。**二选一**：补启动恢复逻辑（更好），或删掉。你判断哪个对。\n5. **三处重复实现 provider 能力推断**：`lib/store.js:174-184`（`defaultCapabilitiesFor`）、`lib/providers.js:108-116`、`lib/providers.js:600-607`（`providerHasCap`）→ 统一复用 `store.js` 的或抽单一 helper\n6. **两处重复的 recalledText 格式化与多目录拼接**：\n   - `lib/providers.js:97-105` 与 `L195-203` 几乎逐字重复 → 合并\n   - `lib/index.js:135-137`、`L204-206`、`L211-214` 三次重复拼 `[project?.path, provider?.workdir, ...addDirs]` → 抽成一个函数\n   - `lib/index.js` `serial` 分支中 `buildAndStart` 往外层 `replies`/`startedList` push 但该分支从不读取（L667-668, L738）→ 确认后删\n\n## C 类：结构优化（3 条）\n\n### C1 [风险中等] index.js 路由 handler 揉五个锁\n\n- **现状**：单个 handler 跨 `L402-814`（412 行），同时维护 `serialBusy`、`activeOrch`（兼任 `orch_*` 与 `parallel:*` 两种语义）、`stopRequested`、`lockHeld`、`orchLockHeld` 五个状态变量\n- **风险**：新增路由或改停止逻辑极易漏释放锁或误判模式（A2 即由此产生）\n- **建议**：收敛为单一状态对象 `roomLock = { mode: 'idle'|'serial'|'parallel'|'orchestrate', id, stopRequested }`，并把 `/api/room/send` 的串行/并行执行体拆成独立函数\n- **要求**：**这项可以先做「抽出 roomLock 对象」这一半，把五变量统一**；整套 handler 拆分如果判断风险过大，出方案即可，但要在报告里说明理由\n\n### C2 store.js ensureExtras 堆积 244 行历史迁移\n\n- **现状**：`L255-499` 按时间顺序叠了十几段一次性迁移，互相覆盖（B2 即由此产生），没有显式 schema 版本号\n- **建议**：拆成「幂等结构兜底（字段类型/数组）」与「按 `state.schemaVersion` 顺序执行的一次性迁移列表」\n- **要求**：加 schemaVersion 字段，把现有迁移编号归位。**不要丢任何一条现有迁移**——每条都要有对应 test 或注释说明它解决什么\n\n### C3 providers.js runProvider 单函数 181 行\n\n- **现状**：`L368-549` 混装 Windows 注册表读取、PATH 去重、`gemini-web`/`agy`/`codex` 三套参数与输出解析、超时与死循环熔断\n- **建议**：把 `readWindowsEnvKeys()` 与三套方言的 `buildSpawnSpec()` / `parseCloseResult()` 拆成纯函数\n\n## D 类：补测试\n\n给以下每个改动补最少一条断言（能覆盖改动点即可，不要凑数）：\n- A2：停止后 `room.orch` 不被污染\n- A3：`projectPath` 为空但指纹存在时审计仍触发\n- A4：缺 agentId 不产生孤儿提案\n- B2：删掉的迁移分支不影响现有迁移结果\n- C2：schemaVersion 迁移幂等（跑两次结果一致）\n\n---\n\n# 硬约束\n\n1. **三仓库同步**：先改 `D:/work-0/dsh-multiagent`，全过后同步到 `multiagent-codex` 和 `multiagent-agy`\n   - ⚠ 变体差异在 `hostAgentId` / `autoMemberIds` / `memberAgentIds` 默认值（`agt_lead` / `agt_codex` / `agt_antigravity`），**不要整文件覆盖**\n2. **每改完一类就跑一次** `node --check` + `node --test test/store.test.mjs`，不要攒到最后\n3. **不要动**：`package.json` 版本号、API 路径、API 响应结构、`docs/`\n4. **不要 commit / push**（我会验完再提）\n5. 剪枝删代码前先 `grep` 确认真的零引用，**报告里贴 grep 结果**\n\n# 验收（我会亲自复核）\n\n- 三仓库 `node --check lib/*.js` 全过\n- 三仓库 `node --test test/store.test.mjs` 全过（20 + 新增）\n- 变体差异仍在\n- 报告里每一项都要给：**文件:行号区间 + 改了什么 + 为什么安全**\n\n# 报告中要包含\n\n1. 逐项完成情况（A2/A3/A4/A5/B1-B6/C1-C3）\n2. 每项的行号区间\n3. 测试输出（三仓库）\n4. C1 如果没做全，说明理由\n5. 你判断**有风险但不得不改**的地方，单独列出来\n\n时间：不设限，一次做完。"
  },
  {
    "round": 76,
    "id": "msg_bbe77a9e",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【超时优化 · 只做这一件事，10 分钟内做完】\n\n## 背景\n\n`D:/work-0/dsh-multiagent` 是多 agent 运行会议室（DSH 插件）。\n\n刚刚把 CLI 通道的超时从「总时长」改成了「空闲」：只要子进程还在输出就不杀，\n连续 2~10 分钟没输出才判僵死，另加 60 分钟硬上限。\n标记在 `lib/providers.js` 搜 `MARK:idle-timeout`；房间层下限在 `lib/index.js` 搜 `TURN_BUDGET_FLOOR_MS`。\n\n**但 API 通道（`runApiProvider`）还是老的死超时**，这次要一起改掉。\n\n## 要改的\n\n### 主任务：`lib/providers.js` 的 `runApiProvider`（约 L218-275）\n\n现状：\n\n```js\nconst timer = setTimeout(() => controller.abort(), Math.max(5000, Math.min(300000, Number(timeoutMs) || 60000)));\n// ...\nbody: JSON.stringify({ ..., stream: false }),\n// ...\nconst raw = await res.text();\n```\n\n问题：`stream: false` + `res.text()` 一次性读全文，中间没有任何输出可以当心跳。\n所以长推理（kimi-k3 / glm 这类 reasoning 模型）跑到 5 分钟就被 `controller.abort()` 砍断，\n和刚才 agy 被砍是同一类问题。\n\n**改法（二选一，你判断哪个更值得做，在报告里说明理由）**：\n\n**方案 A（彻底）**：改成 `stream: true` + SSE 解析，每收到一个 chunk 就重置空闲计时器。\n- 空闲阈值建议 90~180 秒（API 首字通常很快，长时间无 chunk 基本就是卡了）\n- 硬上限建议 30 分钟\n- 要保留 `usage` 统计（流式的 usage 在最后一个 chunk 里，`stream_options: { include_usage: true }` 能拿到；拿不到就留 null，不要因此判失败）\n- 要兼容不支持流式的端点：如果响应不是 `text/event-stream`，回退到原来的 `res.text()` 路径\n\n**方案 B（保守）**：不改成流式，但把单一定时器拆成两个阶段：\n- 连接/首字节超时：60 秒（`fetch` 到拿到 `res` 之间）\n- 读取整体超时：按 `Math.max(300000, Number(timeoutMs) || 0)`，上限提到 600000\n- 这样至少不会因为推理慢被砍\n\n**注意**：无论选哪个，都要保证 `ACTIVE_ABORTS` 登记/清理不变（`/stop` 要靠它中止请求），\n异常分支的 `abortEntry.stopped` 判断也要保留。\n\n### 附带任务：扫一遍还有没有别的死超时\n\n在 `lib/` 下搜 `setTimeout` + `abort`/`kill`/`reject` 的组合，\n找出**其它**「从启动算总时长、不看有没有进展」的地方。\n\n已知的这两处已经处理过，不要重做：\n- `providers.js` 的 `MARK:idle-timeout`（CLI）\n- `index.js` 的 `TURN_BUDGET_FLOOR_MS`（房间层）\n\n找到新的就列出来 + 给判断（是真问题还是合理的），**不要顺手改**——先报告，我决定。\n\n## 验收\n\n1. `node --check lib/providers.js` 通过\n2. `node --test test/store.test.mjs` 全过（当前 25/25）\n3. 如果有真实的 API key 可用，实跑一次验证；没有就写一个不依赖网络的单元测试覆盖超时分支（比如注入一个 mock fetch）\n4. 三仓库同步：`multiagent-codex` 和 `multiagent-agy` 的 `lib/providers.js` 也要改\n   - ⚠ 变体差异只在 `store.js` 的 hostAgentId/memberId 默认值，**providers.js 三份可以完全一致**\n\n## 纪律\n\n- **不要 commit / push**（提交信息我统一写，你只管改代码 + 跑测试）\n- 不要动其他超时点（发现了报告就行）\n- 不要动 package.json / docs\n- 报告里给：文件:行号区间、选 A 还是 B 及理由、测试输出、发现的其它死超时清单\n\n时间：10 分钟。做完直接给结论，不要展开分析。"
  },
  {
    "round": 77,
    "id": "msg_e56012cd",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【复杂度分析 + 剪枝 + 流程优化 · 只读，不改代码】\n\n## 背景\n\n`D:/work-0/dsh-multiagent` 刚经历一轮大规模重构。**以下都是新做的，不要当成问题报**：\n\n1. `agent.status` 拆成 `adminStatus`（存盘，只放 active/offline/disabled/archived）+ `status`（派生，出口用 `deriveAgentStatus` 现算）。搜 `MARK:agent-admin-status`\n2. 新建 `lib/room-ops.js`（120 行）：`createRoomLock` / `extractProposals` / `handleRoomReply` / `stopRoomRun`\n3. `ensureExtras` 拆成 `ensureStructure(s)` + `SCHEMA_MIGRATIONS`（按 `state.schemaVersion` 顺序跑，当前 v8）。搜 `MARK:schema-version-migrations`\n4. 四层超时全改成「空闲判据」：CLI 子进程 / API 的 SSE / dsh-lead / gemini-web，房间层留 65 分钟 floor。搜 `MARK:idle-timeout`、`MARK:lead-idle-timeout`、`TURN_BUDGET_FLOOR_MS`\n5. UI：成员卡改成点一下切换启停（原来还有独立的 ⏻ 按钮和勾选态）。搜 `MARK:member-click-toggles`\n\n上一轮已经查过 bug 和死代码，**这次重点是「复杂度」和「流程」**，不是再找一遍 bug。\n\n## A. 复杂度热点（要量化，不许凭感觉）\n\n对 `lib/` 下每个 .js 文件，统计并给出表格：\n\n| 文件 | 行数 | 顶层函数数 | 最长函数（名字/行数） | 参数最多的函数 | 最深嵌套（函数名/层数） |\n\n**自己写脚本统计**（用 Node 读文件 + 正则或简单解析），不要手数。\n\n然后给 **top 5 最该拆的**，每条说明：为什么是它、拆成什么、拆了之后谁受益。\n\n判断标准按这个优先级：\n1. 单函数 > 100 行\n2. 参数 > 5 个\n3. 嵌套 > 4 层\n4. 一个函数里混了两种以上职责（比如既解析又执行又写盘）\n\n## B. 剪枝（重点查「刚改动可能留下的冗余」）\n\n按这五条逐个查，每条都要给文件:行号或明确说「没有」：\n\n1. **adminStatus 拆分后**：还有没有地方在手工写 `a.status = ...`？还有没有代码用 `a.status === 'offline'` 去判断人工态（应该用 `adminStatus`）？\n2. **ensureStructure / SCHEMA_MIGRATIONS 拆分后**：老的 `ensureExtras` 逻辑有没有残留（比如同一个兜底在两处都做了）？`SCHEMA_MIGRATIONS` 里有没有互相覆盖的迁移（后一个必然覆盖前一个的结果）？\n3. **room-ops.js 抽出去之后**：`index.js` 里是不是还留着同名的旧函数副本？`createRoomLock` 引入后，原来那五个锁变量（`serialBusy`/`activeOrch`/`stopRequested`/`lockHeld`/`orchLockHeld`）是不是真的都没了？\n4. **四层超时改造后**：有没有哪一层的判断被上下层完全覆盖、等于多余？比如某个 `raceWithTimeout` 的时限比它内部那层的硬上限还短。\n5. **UI 合并后**：`uiState.memberIds` 相关还有没有死代码？`selectedMembers` / `.room-member` 的 onchange / `autoIds` 现在各自还有谁在用？\n\n## C. 流程优化（这是本次重点）\n\n把「用户在会议室发一句话」→「所有成员回复完成」的完整链路画出来，按这个格式：\n\n```\nPOST /api/room/send\n  → index.js:函数名(L行号)\n    → 做了什么（读/写/派生）\n    → 调用 store.xxx(L行号)\n      → mutate() 写盘一次\n  → ...\n```\n\n在链路图标完之后，回答这四个问题：\n\n1. **写盘次数**：一次召集从头到尾，`state.json` 被完整写了几次？哪些可以合并成一次 `mutate`？\n2. **refresh 次数**：前端一次召集会触发几次 `refresh()`？有没有多余的轮询？\n3. **串行链的关键路径**：串行模式下，一个成员跑完到下一个成员开始之间，有多少是「纯等待」、多少是「必要工作」？\n4. **可以砍掉的层**：链路上有没有「只是为了转发参数」的中间函数？有没有「同一个判断在三层各做了一次」？\n\n## 输出格式\n\n```\n## A. 复杂度热点\n（表格 + top5）\n\n## B. 剪枝\n（五条逐条回答，带行号）\n\n## C. 流程链路\n（链路图 + 四个问题）\n\n## 总结\n最该先做的 3 件事，按「改完能省多少」排序\n```\n\n## 纪律\n\n- **不改任何文件**，本轮只读\n- 统计要跑脚本，不要手数\n- 不确定的标「待确认」，不要猜\n- 报告 120 行内，宁少勿滥\n- 已经修过的（A1/A6/D1、六处 bug、六处剪枝）不要再报一遍\n\n时间：20 分钟。"
  },
  {
    "round": 78,
    "id": "msg_1233e44e",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": false,
    "forbidsWrite": false,
    "text": "【性能优化 · 写盘合并 + 指纹复用 + 环境缓存 + 轮询 · 只做这四块】\n\n## 背景\n\n上一轮你自己做的复杂度分析给了这些结论，这次就按它们做：\n\n- 一次召集写 `state.json` `1+2N+P+S` 次（4 人 2 提案 + 总结 = 12 次全库重写）\n- 串行链上前后两个成员的目录指纹扫描完全重复（后者的 before 就是前者的 after）\n- `providers.js` 每次 spawn 都同步跑 `reg query` + `where node`\n- 前端 15s 轮询在无活跃任务 / 页面隐藏时都在空转\n\n**明确不做**：`store.js:createStore`（931L）和 `index.js:apply`（829L）的拆分。那个风险太大，这轮不碰。\n\n## 1. 写盘合并（最大收益）\n\n### 1a. 单成员：提案 + 消息更新合成一次 mutate\n\n- 位置：`index.js` `startAgentTurn` 里（你自己标的 L190-220 那段）\n- 现状：`extractProposals` 后循环调 `store.createProposal`（每个提案一次写盘），\n  然后 `store.updateRoomMessage`（又一次）\n- 目标：一次原子 `mutate` 内同时完成「写提案 + 更新消息状态」\n- **硬要求**：失败时不能留孤儿提案 —— 要么都写、要么都不写。这正是上一轮 A4 修过的问题，别退化。\n\n### 1b. 并行模式：开场 N 条 running 占位合成一次\n\n- 位置：`index.js` 并行分支（发出 N 个 `buildAndStart` 之前）\n- 现状：每个成员一条 `appendRoomMessage`（N 次写盘）\n- 目标：加一个批量接口，一次写完 N 条占位\n\n### 1c. `maybeSummarizeRoom` 别调全量 `roomSnapshot`\n\n- 位置：`index.js:255` 附近\n- 现状：为了读一个字段调 `roomSnapshot()`（全库 `structuredClone` + 派生状态）\n- 目标：在 store 内部判断，或提供轻量接口（只读必要字段）\n\n## 2. 串行链指纹复用\n\n- 位置：`index.js` 串行分支里 `buildAndStart` 的前后指纹计算\n- 现状：上一成员的 `afterFingerprint` 和下一成员的 `beforeFingerprint` 扫同一棵目录树\n- 目标：串行链上把上一轮的 `after` 直接作为下一轮的 `before` 传下去\n- **前提要在代码注释里写清楚**：这个复用只在「两个成员之间没有第三方改文件」时成立。\n  串行链上确实成立（下一个还没启动），但如果将来加了「成员之间跑钩子」就得改回来。\n- 并行模式**不能**复用（多个成员同时在改）\n\n## 3. 环境探测缓存\n\n- 位置：`providers.js` 的 `readWindowsEnvKeys()` 和 `findNodeDir()`\n- 现状：每次 spawn 同步跑 `reg query HKCU\\\\Environment` + 探测 node 目录\n- 目标：进程内缓存 + 短 TTL（30 秒左右），可用环境变量关掉（比如 `DSH_NO_ENV_CACHE=1`）\n- 注意：缓存失效最坏情况只是多跑一次，**不能导致 API key 读不到**\n- 第一次调用仍然要真实执行\n\n## 4. 前端轮询\n\n- 位置：`ui-client.js` 那个 15s `setInterval`\n- 现状：面板一打开就永久轮询，不管有没有任务在跑\n- 目标：`workingCount === 0` 或 `document.hidden` 时不发请求\n- **这里有个陷阱你必须自己解决**：停了轮询，任务什么时候完成怎么知道？\n  - 可选方案 A：保留低频兜底（比如任务空闲时 60s 一次）\n  - 可选方案 B：任务开始（发出的请求返回后）才启动轮询，空闲后停掉\n  - 你选一个，在报告里说明理由，别把「任务完成了但界面不知道」的 bug 引进来\n\n## 验收（必须给数字）\n\n1. 三仓库 `node --check` + `node --test` 全过（当前 26/26）\n2. **实测写盘次数**：跑一次 2 成员的召集，数 `state.json` 被完整写了几次\n   - 方法自己定（临时包一层 `mutate` 计数、或数文件 mtime 变化次数都行）\n   - **改前改后都要给数字**，不要只说「减少了」\n3. 提案功能不能坏：确认 `[[PROPOSAL]]` 语法仍能被提取并落盘\n4. 串行链指纹复用不能导致假跑审计误报（`claim_without_diff` 该触发时还要触发）\n\n## 纪律\n\n- **不 commit / push**（我验完再提）\n- 不改 `createStore` / `apply` 的结构\n- 每改完一块跑一次测试，不要攒到最后\n- 三仓库同步：`multiagent-codex` / `multiagent-agy` 的 `index.js` `providers.js` `ui-client.js` 也要改\n  - ⚠ 变体是 **CRLF 换行**，主仓是 LF；用文本替换前先归一化\n  - ⚠ 变体差异只在 `store.js` 的 hostAgentId / memberAgentIds 默认值，这三个文件应该可以完全一致\n- 报告里给：文件:行号、写盘次数改前/改后、每块的测试输出\n\n时间：25 分钟。做完直接给结论。"
  },
  {
    "round": 79,
    "id": "msg_d43c9b53",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【把技术债还干净 · 分三档做，每档做完跑一次测试】\n\n## 背景\n\n前几轮已经把 bug 修完、写盘合并做完（29/29 测试通过）。这轮清剩下的结构性债务。\n\n上一轮我做过量化评估，结论是：**能安全还的债有三档，另有两件不该碰**。下面按这个分组。\n\n## 硬约束（先读这条）\n\n1. **绝对不能破坏 `mutate` 的事务语义**。A4（孤儿提案）和 perf-1（写盘原子性）都建立在\n   「一次 mutate 内要么全写要么全不写」上。任何写操作**必须仍然整个包在 `mutate(` 里**，\n   不许为了拆文件把它挪到外面。改完逐项检查一遍。\n2. 每档做完跑一次 `node --check` + `node --test`，不许攒到最后。\n3. 三仓库同步（`multiagent-codex` / `multiagent-agy`）。\n   - ⚠ 变体是 CRLF，主仓是 LF。文本替换前先归一化，或者用行号 splice。\n   - ⚠ 变体差异只在 `store.js` 的 hostAgentId / memberAgentIds 默认值。\n4. **不 commit / push**。\n\n---\n\n## A 档：零风险（先做这档，做完立刻验）\n\n### A1. 抽 7 个纯函数出 createStore\n\n这几个函数不碰 `mutate`、不碰闭包里的 `s`，可以原样提到模块级：\n\n```\nisValidStateShape        4 行   store.js:591\nensure                   4 行   store.js:595\nevent                   10 行   store.js:730\nsnapshot                 7 行   store.js:762\npackPrompt              12 行   store.js:788 附近\nbuildRoomMessageRecord  22 行   store.js:1289\ncompressOldArchives     20 行   store.js:1516\n```\n\n合计约 112 行。抽出去之后 `createStore` 里改成直接引用。\n\n⚠ 注意：`snapshot()` 和 `event()` 可能通过闭包读了别的东西（`s`、`base`、`logPath`），\n先确认它们真的是纯的；不是纯的就别硬抽，在报告里说明。\n\n### A2. 21 条路由瀑布改成数组表\n\n```\nindex.js 现在是：if (path === '/api/project') ... else if (path === '/api/phase') ...\n共 21 条（L545-L613）\n```\n\n改成：\n\n```js\nconst ROUTES = [\n  ['/api/project', async (body, res) => ...],\n  ...\n];\nconst hit = ROUTES.find(([p]) => p === path);\nif (hit) return hit[1](body, res);\n```\n\n**行为必须完全不变** —— 包括每条的返回值形状、错误码、以及那些有特殊前置判断的\n（`/api/task/dispatch` 要先查 `riskAccepted`、`/api/room/send` 是另一个大块）。\n有特殊逻辑的保持内联写法也行，只把无脑转发的那批抽出来。\n\n---\n\n## B 档：低风险（A 档验完再做）\n\n### B1. `startParallelSettle` 403 行按阶段切\n\n- 位置：`index.js:450` 起\n- 现状：一个函数干完「准备成员 → 启动 → 收敛 → 收尾」，内含 45 处 `await`、34 处 `store.`、17 处 `roomLock.`\n- 目标：切成 `prepareParallelMembers` / `launchParallel` / `settleParallel` / `finishParallel` 四个函数\n- **不改签名对外行为**，只是把线性代码分段。`store`、`roomLock` 用闭包捕获或参数传入都行，你选省事的。\n\n### B2. 三层重复的 provider 可用性判断收敛\n\n- `index.js:641-649`（bridge filter）\n- `index.js:312-315` / `131,154`（`providerStatus` + `canAuto`）\n- `providers.js:584-591`（又调一次 `providerStatus` 判桥接）\n\n抽一个 `resolveProviderRunability(agent, provider, providers)` 返回\n`{ canRun, kind, reason }`，三处都调它。**判据不能变**，只是不再各写一遍。\n\n### B3. 四层重复的超时解析收敛\n\n- `index.js:694` / `:336` → `turnBudgetMs`(`:84-88`) → `providers.js:595` → `providers.js:238`\n\n都在重复 `Number(timeoutMs) || Number(provider.timeoutMs) || fallback`。抽一个\n`resolveTimeoutMs({ timeoutMs, provider, fallback })`，四层都用它。\n\n⚠ 注意各层的 fallback 值不同（180000 / 60000 / 300000），抽的时候要把 fallback 作为参数，\n**不要把默认值统一掉**——统一了会改变现有行为。\n\n---\n\n## C 档：中等风险（B 档验完再做，做完必须重点验）\n\n### C1. createStore 按职责标出分区，但**不拆文件**\n\n不要拆成多个 .js 文件（44 个函数共享闭包，拆了要改 44 处签名，收益只是文件短）。\n改成：在 `lib/store.js` 内部用醒目的分区注释隔开四块，并在文件顶部的文档注释里列出索引：\n\n```\n// ============ 分区 1/4 持久化：load / save / mutate / recover ============\n// ============ 分区 2/4 看板 CRUD：project / agent / task / run / proposal ============\n// ============ 分区 3/4 会议室：message / recall / summary / archive ============\n// ============ 分区 4/4 派生视图：snapshot / summary / roomSnapshot / roomAttention ======\n```\n\n目的：让读的人知道 44 个函数各自属于哪块，而不是真的搬家。\n**这一步只加注释和调整函数顺序（可选），不改任何逻辑。**\n\n### C2. 给未覆盖的写路径补 3~5 条测试\n\n现有 29 条测试直接调用过 27 个 store 方法。补上这些没测到的：\n\n- `load()` 在 state.json 损坏时的恢复（已有第 10 条测了部分，看还缺什么）\n- `recover()` / `reconcileOnStartup()` 的边界\n- `archiveOldMessages` 的失败重试路径\n\n补的时候用 `events.jsonl` 数写盘次数（这个技巧前一轮用过，`countEvents()`）。\n\n---\n\n## 明确不做（会驳回）\n\n1. **`createStore` 整拆成多个文件** —— 44 个函数共享 `mutate` 闭包，拆了要么传 44 次，要么改 class 全改 `this`。收益只是「文件变短」，代码没变简单，风险是事务语义悄悄退化。\n2. **把 `roomLock` 抽出 `apply`** —— 刚在 A2（stop 污染 room.orch）上踩过，没有足够理由再动。\n\n如果做完以后你觉得某件「不做」的其实该做，在报告里说明理由，别直接做。\n\n---\n\n## 验收\n\n1. 三仓库 `node --check` 全过\n2. 三仓库 `node --test` 全过（29 → 32+，取决于 C2 补了几条）\n3. **行为不变**：A2 那组测试（停止不污染 room.orch）、A4（孤儿提案）、perf-1（写盘原子）必须仍然通过\n4. 写盘次数不能退化（跑一次 2 成员 2 提案的召集，对比前一轮的 9→5 / 9→4）\n5. 报告里给：每项的文件:行号、A/B/C 各档做完时的测试结果、没做的项及理由\n\n## 纪律\n\n- 不 commit / push\n- 每档验完再进下一档，**A 档不过不许碰 B**\n- 不确定的标「待确认」，不要猜\n- 报告 100 行内\n\n时间：30 分钟。做完直接给结论。"
  },
  {
    "round": 80,
    "id": "msg_5228e06c",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【修三个真问题 · 都不是优化，是坏了的】\n\n## 背景：我刚查出来的三件事\n\n### ㈠ 单点攻坚从来没有执行器\n\n`store.dispatchTask` 只做「校验 → buildPrompt → 建 run(queued) → task 标 running → 写盘 → return」，\n**不调 `runProvider`**。全仓搜不到任何地方扫 `queued` run 去执行。\n\n证据：当前 state 里 7 条 queued run，最老的 `run_5b15499f` 停在 11-26（9 天前）。\n\n**这也解释了之前那 5 个僵尸成员** —— 它们的 queued run 让 `hasOtherActive` 永远为真。\n\n### ㈡ 默认召集带上了全部成员（这是我上一轮改坏的）\n\n`/api/room/send` 里 `serial = body.serial !== false`（默认串行），\n而 `ui-client.js` 的 `sendRoom` / `autoDiscuss` 读 `.room-member:checked`。\n上一轮把成员卡改成「checked 恒等于已启用」之后，等于把 `memberAgentIds` 全部 4 个都带上。\n\n实测耗时：agt_lead 16s / **agt_antigravity 257s（中位）** / agt_codex 26s / agt_gemini 3s\n串行全带 = **302 秒**；只带 `autoMemberIds`（lead + codex）= **42 秒**。\n\n### ㈢ 工程纪律是空检查\n\n`if (body.riskAccepted !== true) return 400` —— 传个 `true` 就过，内容一个字不看。\nUI 的协议横幅早删了（`MARK:no-risk-banner`）。现在这条纪律的真实状态是「记得传 true 就行」。\n\n---\n\n## 要修的\n\n### 修复 1：给单点攻坚补执行器（最重要）\n\n**做法**：复用圆桌那套，不要另写一套。\n\n现在圆桌的链路是：`startAgentTurn` → `runProvider` / `askDshLead` → `store.finishRun`。\n\n单点应该是同一个内核：\n\n```\ndispatchTask 建 run 后 → 后台起一个执行 → runProvider/askDshLead → finishRun 写回\nHTTP 立即返回，跟 /api/room/send 同构\n```\n\n**必须处理**：\n1. **并发**：同时派多个 task 怎么办？给个上限（比如同时跑 2 个），多的排队。\n   ⚠ 单点**不占** `roomLock`（那是圆桌的锁），要有自己的并发控制。\n2. **超时**：走现有的 idle 判据（`runProvider` 内部已有），不要再套一层死超时。\n3. **失败收敛**：`runProvider` 返回 `ok:false` 时把 run 标 `failed` 并写 `result` 存错误摘要，\n   **不能让它留在 queued**（那正是现在的问题）。\n4. **adminStatus 二次校验**：`dispatchTask` 建 run 时已经查过，执行时再查一次\n   （排队期间可能被停用）。\n\n**遗留数据**：那 7 条 queued run 你要处理掉。是标 `failed`（带原因「从未执行」）还是直接删，\n你判断 —— 但要在报告里说明理由。\n\n### 修复 2：默认召集回到 `autoMemberIds`\n\n`ui-client.js` 的 `sendRoom` 和 `autoDiscuss`：\n\n```js\n// 现在\nconst agentIds = [...root.querySelectorAll('.room-member:checked')].map(x => x.value);\n```\n\n改成：**默认用 room.autoMemberIds（快的那批），用户显式点过别的才扩展**。\n\n关键是要区分「用户主动选了谁」和「默认全选」：\n- 如果这一轮用户没动过成员卡 → 用 autoMemberIds\n- 如果用户点过 → 用他的选择\n- 无论哪种，都要过滤掉 `adminStatus !== 'active'`\n\n**别只改默认值** —— 要让「想用 agy 的时候手动点它」这个操作真的生效。\n\n### 修复 3：工程纪律要么真检查要么明说\n\n现在是「看起来有检查，实际没有」，这个状态最糟。二选一，你判断：\n\n**方案 A（真检查）**：`riskAccepted` 改成必填对象\n\n```js\nriskAccepted: { impact: '人格/记忆/隔离/代码/运行时', rollback: '怎么回滚', log: '日志写哪' }\n```\n\n缺字段 → 400，并在错误里说清缺什么。\n\n**方案 B（明说）**：删掉这个参数，在 API 文档和错误信息里写明「工程纪律靠 AGENTS.md 约束，\n接口不做校验」，调用方不用传了。\n\n**不要选「保持现状」**。选哪个都行，报告里说明理由。\n⚠ 如果选 A，注意 `/api/room/send`、`/api/task/dispatch` 两处都要改，\n    而且现有调用方（`room.mjs`、UI、MCP 工具）必须同步改，否则会全线 400。\n\n---\n\n## 硬约束\n\n1. **不能破坏 `mutate` 事务语义** —— 9 个写方法必须仍整个包在 `mutate(` 里。\n2. 每修一项跑一次 `node --check` + `node --test`（当前 33/33）。\n3. 三仓库同步（`multiagent-codex` / `multiagent-agy`）。\n   - ⚠ 变体 CRLF，主仓 LF。用行号 splice 或先归一化。\n   - ⚠ 变体差异只在 `store.js` 的 hostAgentId / memberAgentIds 默认值。\n4. **不 commit / push**。\n\n## 验收（要给实测，不许只说\"改好了\"）\n\n1. **单点攻坚实测**：建一个 task → `POST /api/task/dispatch` → 轮询到 run 变成\n   `done` 或 `failed`（**不能停在 queued**），把过程贴出来。\n2. **默认召集实测**：不改成员卡直接发一句 → 确认只带了 autoMemberIds 里的人；\n   手动点 agy 再发 → 确认这次带上了 agy。\n3. **工程纪律实测**：按你选的方案验一次（A：缺字段应 400；B：不传也能过）。\n4. 7 条遗留 queued run 处理后的状态。\n5. 三仓库 `node --check` + `node --test` 结果。\n\n## 纪律\n\n- 不 commit / push\n- 三项分开做，每项验完再做下一项\n- 不确定的标「待确认」\n- 报告 80 行内\n\n时间：30 分钟。"
  },
  {
    "round": 81,
    "id": "msg_0455b94a",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": true,
    "text": "【判断一个优化值不值得做 · 先别改代码】\n\n## 背景数据（我量的，你可以自己复核）\n\n会议室的成员耗时（从 room 消息时间戳统计，26 条有效样本）：\n\n    成员                中位      平均     样本\n    agt_antigravity     257s     278s     14 条\n    agt_kimi             57s      30s      2 条\n    agt_codex            26s      15s      2 条\n    agt_lead             16s      11s      2 条\n    agt_glm             5.6s     5.6s      1 条\n    agt_gemini          2.7s       5s      3 条\n    agt_qwen            0.7s     0.7s      1 条\n\n`buildRoomPrompt` 实测：单成员完整 prompt **1531 token**（召回占 26%），4 成员一轮 6124 token。\n\n成员能力分两类（看 `providerHasCap(provider, 'fsRead')`）：\n- **有**：agy / codex（`FULL_TOOL_CAPS`，会自己 `read_file` / `grep`）\n- **没有**：qwen / glm / kimi / gemini（API 成员，本来就不读文件）\n\n知识库现状：`D:/work-0/知识库/协同面板/` 5 篇 15.3 KB ≈ 10k token。\n\n## 我的提案\n\n1. 从知识库提炼一份 **1 KB** 的 `.project-context.md` 放项目根目录\n   （只留：文件职责表 / 关键 MARK 清单 / 踩过的坑。不要架构图、不要历史沿革）\n2. `buildRoomPrompt` 里**只对有 `fsRead` 能力的成员**注入这 1 KB\n3. 内容只写「变得慢的东西」：文件职责、设计取舍、坑。**不写端口号、行数、版本号**（会过期）\n\n## 我要你判断的四件事\n\n### ① 值不值得做\n\n给明确结论（值得 / 不值得 / 有条件值得），并说明理由。**你可以否定我。**\n\n### ② 注入多少字最合适\n\n自己算：注入 N token × 有 fsRead 的成员数 × 轮数 = 增量成本；\n对比「成员少读一个文件能省多少 token」（参考：`store.js` 237 KB，\n按 `maxBytes` 64 KB 上限读一次 ≈ 43k token）。\n\n**给一个具体数字区间，不要只说\"越少越好\"。**\n\n### ③ 关键不确定：成员拿到背景后真的会少读文件吗\n\n这是整个提案成立的前提，**我不确定**。你能不能验？\n\n几个可能的验法（你自己选或想更好的）：\n- 给 agy 发一个「带背景」和一个「不带背景」的任务，比较它的工具调用次数 / 耗时 / 输出里提到的文件路径\n- 从 `state/room*.jsonl` 或 `events.jsonl` 里翻历史，看 agy 的回复里有多少是「我正在读 X 文件」这类\n- 直接在 prompt 里加「不必通读代码」的指令，看耗时变化\n\n**验不出来就说验不出来**，别编。\n\n### ④ 有没有更好的替代方案\n\n比如：\n- 不注入 prompt，改成给成员一个 `read_project_context` 工具（它自己决定读不读）\n- 或者只在 `dispatchTask`（单点攻坚）注入，圆桌讨论不注入\n- 或者干脆不做，把时间花在别的地方\n\n如果你觉得有更值的做法，直接说。\n\n## 纪律\n\n- **先别改任何代码**，这轮只判断\n- 数据要自己复核，别直接引用我给的数字\n- 不确定的标「不确定」\n- 结论要能直接落地（要么做，要么不做，要么改成什么）\n- 报告 60 行内\n\n时间：15 分钟。"
  },
  {
    "round": 82,
    "id": "msg_e65527b4",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【按你自己给的方案落地 · 三项小改动】\n\n你自己那份判断我采纳了。数据纠偏（token 偏高 2.7 倍、agy 中位是 125.7s 不是 257s、开场不必通读）\n和你指出的错绑项目坑都对。**按你说的做，不要改回我原来那个方案。**\n\n## 三项\n\n### 1. 建项目上下文文件\n\n- 位置：三仓库根目录各一份（`dsh-multiagent` / `multiagent-codex` / `multiagent-agy`）\n- 文件名：`.project-context.md` 还是 `AGENTS.md`，**你选**，在报告里说明理由\n  （考虑：CLI 成员 agy/codex 会不会自动读 AGENTS.md；变体之间内容差异只有 hostAgentId 那几处）\n- 大小：**1~1.5 KB，硬上限 2 KB**\n\n**内容你从这两处提炼**：\n- `D:/work-0/知识库/协同面板/` 那 5 篇（15.7 KB）\n- 代码里的 MARK（`grep -o \"MARK:[a-z-]*\"` 全仓）\n\n只要三类：\n1. **核心文件职责表**（store / index / providers / ui-client / room-ops 各管什么，一句话）\n2. **关键 MARK 清单**（改之前该搜哪个标记）\n3. **高危坑**（`mutate(` 事务边界不能破、超时链要对齐、变体 CRLF、假跑审计的前提）\n\n**明确不写**：行数、端口号、版本号、commit hash —— 这些会过期，写进去就是负债。\n\n### 2. `dispatchTask` 注入\n\n- 位置：`store.js` 的 `dispatchTask`（构建 prompt 那里）\n- 行为：读项目根的上下文文件，硬截断 2 KB，拼进 prompt\n- **文件不存在时静默跳过**，不能抛错、不能警告刷屏\n\n### 3. 圆桌只加半句提示\n\n- 位置：`providers.js` 的 `buildRoomPrompt`\n- **只给 `providerHasCap(provider, 'fsRead')` 为真的成员**加一句，类似：\n  「项目根有 `.project-context.md`（或 AGENTS.md）时先读它再动手」\n- **绝不注入正文** —— 房间绑的 project 会和当轮话题不一致，注入正文会污染\n- 增量控制在 **30 token 以内**\n\n## 硬约束\n\n1. 圆桌 `buildRoomPrompt` **不许注入任何正文**，只加提示句\n2. 注入必须硬截断，宁可截半也不要超\n3. 文件缺失 / 读失败 → 静默跳过\n4. 三仓库同步，变体差异（hostAgentId / memberAgentIds）不能动\n5. **不 commit / push**\n\n## 验收\n\n1. 三个上下文文件的实际大小（1~1.5 KB，报数字）\n2. `dispatchTask` 实测：\n   - 有文件时 → prompt 里能看到背景段\n   - **把文件临时改名 → 派活仍然成功**（静默跳过，不报错）\n3. 圆桌 prompt 增量实测（对比加提示前后的 token 数，应 < 30）\n4. 三仓库 `node --check` + `node --test`（当前 36/36）\n5. 报告里说明：文件名选了哪个、为什么\n\n## 纪律\n\n- 不 commit / push\n- 三项可以一起做完再验\n- 报告 50 行内\n\n时间：20 分钟。"
  },
  {
    "round": 83,
    "id": "msg_0a3c8984",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【把你提的三个方向落地 · 第 1 项必做，后两项你判断】\n\n你自己在上一轮报告里给了三个「比优化开场几百 token ROI 更高」的方向。这次就来处理。\n\n## 方向 1（必做）：三仓同步脚本化\n\n**这是真痛点。** 这几轮我手工同步踩过的坑：\n\n- 主仓 LF、变体 CRLF，`t.includes(old)` 直接失败\n- `git apply` 报 `repository lacks the necessary blob`，退回 `--reject` 留一堆 `.rej`\n- 文本匹配失败后改用行号 splice，但变体之间行号不一致\n- 只锚定尾部的替换把 CSS 块主体留在原地（只删掉了最后一行）\n- 同步完忘跑变体测试，结果 20/5\n\n**要求**：写一个 `scripts/sync-variants.mjs`（放主仓 `dsh-multiagent`）。\n\n**功能**：\n1. 从主仓取指定文件的当前改动（对比 HEAD 或指定 base）\n2. **归一化换行符**后再生成 patch / 做替换\n3. 应用到 `multiagent-codex` / `multiagent-agy`\n4. **自动验证**：三仓 `node --check` + `node --test`，不一致就报出来\n5. **保留变体差异**：`store.js` 里的 `hostAgentId` / `memberAgentIds` / `autoMemberIds` 不能被覆盖\n6. `--dry-run` 模式：只报告会改什么，不落盘\n7. 失败时**不留半成品**（要么全成功要么回滚）\n\n**用法设计你定**，但要能一条命令跑完常见场景。比如：\n\n```bash\nnode scripts/sync-variants.mjs --files lib/store.js,lib/index.js --dry-run\nnode scripts/sync-variants.mjs --files lib/providers.js\n```\n\n**验收**：自己造一个改动（比如在某文件加一行注释），用脚本同步到两变体，然后跑三仓测试确认 38/38。\n\n## 方向 2（你判断）：拆小单轮改造粒度\n\n问题是「一个任务干 772 行」导致单轮耗时 619s。\n\n**两个可能的落法**：\n- **A. 工具化**：`dispatchTask` 里加个粒度检查 —— 如果 task 描述里出现「全量/三仓/重构」这类词，或者预估改动文件数 > N，返回警告（不阻塞，只提示拆小）\n- **B. 写进约定**：在 `.project-context.md` 或 `AGENTS.md` 里写一条「单任务改动不超过 N 个文件，超了先拆」\n\n**你判断哪个更实际**。工具化可能误报，约定可能被忽略。选一个，说明理由。**也可以说这个方向不值得做成代码**。\n\n## 方向 3（你判断）：按任务降模型档位\n\n现在是 agy 默认 `gemini-4-carbon-medium`，硬活才升 Neon。\n\n**问题是**：谁来判断「这是硬活」？\n\n- 靠 task 描述的复杂度？不可靠\n- 靠成员的 role？role 是固定的\n- 靠项目？也不对\n\n**你判断这个方向能不能落地**。如果能，给方案；如果不能（因为「判断难度」本身不可靠），直说，不要硬做。\n\n---\n\n## 硬约束\n\n1. **不破坏现有 38 条测试**，脚本本身可以加测试\n2. 三仓库状态目前是**干净的**（都已提交推送），你可以放心改\n3. 新脚本放主仓 `scripts/`，不加到变体（变体不需要自己同步自己）\n4. **不 commit / push**\n\n## 验收\n\n1. `scripts/sync-variants.mjs` 能跑通，`--dry-run` 和实际同步都验一次\n2. 造一个真实改动，同步后三仓 38/38\n3. 方向 2 和 3 的判断结论（做/不做 + 理由）；做了就验，不做就说清为什么\n4. 报告里给：脚本用法、同步实测结果、方向 2/3 的结论\n\n## 纪律\n\n- 不 commit / push\n- 方向 2/3 **先判断再动手**，别为了\"有交付\"硬做\n- 报告 60 行内\n\n时间：25 分钟。"
  },
  {
    "round": 84,
    "id": "msg_76149f6b",
    "project": {
      "id": "prj_6ff8611b",
      "name": "终末协议0017",
      "path": "D:\\work-0\\final0017"
    },
    "actual": [
      "agt_antigravity"
    ],
    "requiresFsRead": true,
    "forbidsWrite": false,
    "text": "【判断 + 给量化方案：按任务类型路由到成员/档位】\n\n## 背景\n\n你之前否决过「按任务自动升降档」，理由是「静态前置判断难度本身不可靠」。\n\n我刚看了 `zhaoxuya520/reverse-skill` 的 `skills/routing.md`（26 KB / 348 行），它的做法是：\n\n```\nBy Target Type      目标是 APK / ELF / 网页 / 移动端\nBy User Intent      意图是解包分析 / 提权 / 拿站 / 逆协议\nBy Toolchain        落到哪套工具\n```\n\n配三个配套协议：`Route Not Matched — Handling` / `Ambiguous Intent Recovery Protocol` /\n`任务完成自检（声称完成前 MUST 通过）`。\n\n**关键区别**：它判断的不是「难不难」，而是「是什么类型」—— 后者可枚举、可判定。\n\n## 要你判断\n\n这套「可枚举类型 → 目标」的路由，能不能用在我们的「多个 agent 选谁干活」上？\n\n## 如果能，给我一份量化方案（这是重点）\n\n**要求：给表，不要给段落。** 我要能直接抄进代码的东西。\n\n### 1. 判断维度\n\n我们的任务该按什么维度枚举？不能是「难度」，要**能从任务描述或上下文客观判定**的。\n\n候选（你自己判断该用哪些、还要加什么）：\n- 改动范围（单文件 / 多文件 / 跨仓）\n- 是否要读代码（纯判断 / 要核实）\n- 产出类型（代码 / 审查 / 文案 / 调研）\n- 是否碰红线（人格 / 记忆 / 状态库）\n\n### 2. 成员画像表\n\n**自己从 state.json 的 77 条 done run 里量**（有 agentId + 耗时 + 任务标题），每行给：\n\n| 成员 | 样本数 | 中位耗时 | 能干什么 | 干不了什么 | 成本 |\n\n「成本」按你的了解填（API 成员按 token 单价，CLI 成员按额度归属）。\n\n### 3. 路由表（核心）\n\n**一行一条规则，条件 → 选谁**：\n\n| 条件 | 首选 | 备选 | 理由 |\n|---|---|---|---|\n\n条件要**可判定**。比如「任务标题含『审查』且改动文件数 > 3」而不是「任务复杂」。\n\n### 4. 未命中怎么办\n\n我们的默认行为是什么？（现在默认是 autoMemberIds 里那 2 个）\n\n### 5. 怎么验证路由对不对\n\n不能改完就算完，要给验证方法。\n\n## 数据自己量\n\n- `~/.dsh/multiagent/state.json` 的 runs（77 条 done）\n- `lib/providers.js` 的 capabilities 定义\n- `.project-context.md` 的文件职责\n- 工程日志里最近几轮的实际任务和耗时\n\n## 纪律\n\n- **不要给「建议考虑」「可以尝试」这种话**，要给能直接落地的表\n- 数据自己复核，别引用我给的数字\n- 如果判断不可行，说清**哪一步不可行**（是维度不可判定？还是数据不够？）\n- **先判断，别改代码**\n- 报告 70 行内，表格优先\n\n时间：20 分钟。"
  }
];

test('routeTask: pure, deterministic, explicit keywords, and full R1..R9 + R0 coverage', () => {
  assert.ok(Array.isArray(ROUTER_KEYWORDS.probe) && ROUTER_KEYWORDS.probe.length > 0);
  assert.ok(Array.isArray(ROUTER_KEYWORDS.forbidWrite) && ROUTER_KEYWORDS.forbidWrite.length > 0);
  assert.ok(Array.isArray(ROUTER_KEYWORDS.redlineFiles) && ROUTER_KEYWORDS.redlineFiles.includes('agent.cordis.yml'));
  assert.ok(ROUTE_TABLE.R1 && ROUTE_TABLE.R9 && ROUTE_TABLE.R0);

  const cases = [
    { name: 'R1 probe', text: '探针测试。只回四个大写字母：PONG。不要解释。', rule: 'R1', primary: 'agt_qwen' },
    { name: 'R2 redline write', text: '修改 agent.cordis.yml 的插件配置并落地', rule: 'R2', primary: 'agt_lead' },
    { name: 'R3 pure copy', text: '【写一个 README · 只要文本，不要写文件】', rule: 'R3', primary: 'agt_kimi' },
    { name: 'R4 pure text', text: '纯讨论：CAP 定理在分布式队列里的取舍，只要文本', rule: 'R4', primary: 'agt_qwen' },
    { name: 'R5 ops', text: '收尾本工程，转交dsh进入日常维护状态', rule: 'R5', primary: 'agt_lead' },
    { name: 'R6 read review', text: '【结构性代码审查 · 只读，不要改文件】', rule: 'R6', primary: 'agt_antigravity' },
    { name: 'R7 read inspect', text: '检验项目目前进度', rule: 'R7', primary: 'agt_codex' },
    { name: 'R8 write multi/cross_repo', text: '【把技术债还干净 · 三仓同步】', rule: 'R8', primary: 'agt_antigravity' },
    { name: 'R9 write single', text: '【修 bug · 只改 D:/work-0/dsh-multiagent/lib/index.js 这一个文件】', rule: 'R9', primary: 'agt_codex' },
    { name: 'R0 fallback', text: '??? OK,?????????', rule: 'R0', primary: 'agt_lead' },
  ];

  for (const c of cases) {
    const r1 = routeTask(c.text, { autoMemberIds: ['agt_lead', 'agt_codex'] });
    const r2 = routeTask(c.text, { autoMemberIds: ['agt_lead', 'agt_codex'] });
    assert.deepEqual(r1, r2, c.name + ' 必须可重放且逐字段一致');
    assert.equal(r1.rule, c.rule, c.name + ' 命中规则不符: ' + JSON.stringify(r1));
    assert.equal(r1.suggested[0], c.primary, c.name + ' 首选不符: ' + JSON.stringify(r1));
    assert.equal(typeof r1.reason, 'string');
    assert.ok(r1.reason.length > 0);
    assert.equal(r1.needsClarify, c.rule === 'R0', c.name + ' needsClarify 标志不符');
    assert.ok(r1.dims && typeof r1.dims.redline === 'boolean');
    assert.ok(['high', 'medium', 'low'].includes(r1.confidence), c.name + ' confidence 必须为封闭三档');
    assert.equal(r1.calibrated, false, c.name + ' calibrated 必须锁定为 false');
    assert.ok(r1.signals && typeof r1.signals.firstLineStrong === 'boolean');
  }

  // JEV 分档检验：首行强命中->high / 仅正文命中->medium / 纯路径兜底、conflict、R0->low
  const jevCtx = { autoMemberIds: ['agt_lead', 'agt_codex'] };
  assert.equal(routeTask('【结构性代码审查 · 只读，不要改文件】', jevCtx).confidence, 'high');
  const bodyOnlyRes = routeTask('【阶段一】\n请把 D:/work-0/dsh-multiagent/lib/store.js 修改并落地', jevCtx);
  assert.equal(bodyOnlyRes.confidence, 'medium');
  assert.equal(bodyOnlyRes.signals.bodyOnly, true);
  assert.equal(bodyOnlyRes.calibrated, false);

  const pathOnlyRes = routeTask('D:/work-0/dsh-multiagent/lib/store.js', jevCtx);
  assert.equal(pathOnlyRes.rule, 'R7');
  assert.equal(pathOnlyRes.confidence, 'low');
  assert.equal(pathOnlyRes.signals.pathFallback, true);

  const conflictRes = routeTask('只读分析，顺便修改 lib/store.js', jevCtx);
  assert.equal(conflictRes.confidence, 'low');
  assert.equal(conflictRes.signals.conflict, true);

  const r0Res = routeTask('帮我看看', jevCtx);
  assert.equal(r0Res.confidence, 'low');
  assert.equal(r0Res.signals.r0, true);

  // 首选不可用时自动切备选；主备均不可用时回落 autoMemberIds
  const degraded = routeTask('【结构性代码审查 · 只读，不要改文件】', {
    autoMemberIds: ['agt_lead', 'agt_codex'],
    unavailableAgentIds: ['agt_antigravity'],
  });
  assert.equal(degraded.rule, 'R6');
  assert.equal(degraded.suggested[0], 'agt_codex');

  const bothDown = routeTask('探针测试。只回四个大写字母：PONG。', {
    autoMemberIds: ['agt_lead', 'agt_codex'],
    unavailableAgentIds: ['agt_qwen', 'agt_glm'],
  });
  assert.deepEqual(bothDown.suggested, ['agt_lead', 'agt_codex']);
});

test('routeTask: redline keywords in pure discussion / read-only MUST NOT trigger R2', () => {
  const pureDiscussion = routeTask(
    '纯讨论：agent.cordis.yml、views.json 和 memory.db 三个文件的隔离原则是什么？只要文本，不要写文件'
  );
  assert.notEqual(pureDiscussion.dims.io_mode, 'write');
  assert.equal(pureDiscussion.dims.redline, false);
  assert.notEqual(pureDiscussion.rule, 'R2');

  const readOnly = routeTask(
    '【结构性分析 · 只读，不要改任何文件】分析 agent.cordis.yml 和 memory.db 的只读审计策略'
  );
  assert.equal(readOnly.dims.io_mode, 'read');
  assert.equal(readOnly.dims.redline, false);
  assert.notEqual(readOnly.rule, 'R2');

  // 对照：真正写操作触及红线文件必须触发 R2 且只给 agt_lead
  const realRedlineWrite = routeTask('修改 memory.db 并同步更新 views.json');
  assert.equal(realRedlineWrite.dims.io_mode, 'write');
  assert.equal(realRedlineWrite.dims.redline, true);
  assert.equal(realRedlineWrite.rule, 'R2');
  assert.deepEqual(realRedlineWrite.suggested, ['agt_lead']);
});

test('routeTask: read-only vs write conflict downgrades to io_mode=read and routes to agt_lead', () => {
  const conflict1 = routeTask('【只读分析 · 同时修改 lib/store.js 落地新功能】');
  assert.equal(conflict1.dims.io_mode, 'read');
  assert.equal(conflict1.dims.redline, false);
  assert.equal(conflict1.suggested[0], 'agt_lead');
  assert.match(conflict1.reason, /冲突/);

  const conflict2 = routeTask('不要改任何文件，但顺便把 lib/index.js 的 bug 修复并重构');
  assert.equal(conflict2.dims.io_mode, 'read');
  assert.equal(conflict2.suggested[0], 'agt_lead');

  // 冲突 + 红线词：仍被降级为 read 且阻断写入（由 agt_lead 拦截确认）
  const conflictRedline = routeTask('只读核查，顺手修改 agent.cordis.yml');
  assert.equal(conflictRedline.dims.io_mode, 'read');
  assert.equal(conflictRedline.dims.redline, false);
  assert.equal(conflictRedline.suggested[0], 'agt_lead');

  // 双重否定“不要只出方案”不是禁写，应正常识别为 write
  const doubleNeg = routeTask('【全盘修复 · 一次做完，不要分批、不要只出方案】');
  assert.equal(doubleNeg.dims.io_mode, 'write');
  assert.equal(doubleNeg.rule, 'R8');
  assert.equal(doubleNeg.needsClarify, false);
});

test('routeTask: R0 safe downgrade returns only agt_lead (never fsWrite) and marks needsClarify=true', () => {
  assert.deepEqual(ROUTE_TABLE.R0.suggested, ['agt_lead']);
  const ctx = { autoMemberIds: ['agt_lead', 'agt_codex'] };

  for (const sample of ['帮我看看', '??? OK,?????????', '', '   ']) {
    const res = routeTask(sample, ctx);
    assert.equal(res.rule, 'R0');
    assert.deepEqual(res.suggested, ['agt_lead'], 'R0 不得拉起 agt_codex 等 fsWrite 成员');
    assert.equal(res.needsClarify, true);
    assert.ok(typeof res.reason === 'string' && res.reason.length > 0);
  }

  // 读写信号冲突也标 needsClarify=true 且只给 agt_lead
  const conflict = routeTask('只读分析，顺便修改 lib/store.js', ctx);
  assert.deepEqual(conflict.suggested, ['agt_lead']);
  assert.equal(conflict.needsClarify, true);

  // 正常命中规则 needsClarify=false
  const normal = routeTask('【结构性代码审查 · 只读，不要改文件】', ctx);
  assert.equal(normal.rule, 'R6');
  assert.equal(normal.needsClarify, false);
});

test('routeTask: 84-round frozen historical replay meets fallback<=15% and 0 fsRead violations', () => {
  assert.equal(FROZEN_84_ROUNDS.length, 84, '固化历史样本必须为 84 轮');

  let fallbackCount = 0;
  let fsReadViolations = 0;
  let forbidWriteViolations = 0;
  let primaryMatch = 0;
  let pairMatch = 0;
  const violationDetails = [];

  for (const item of FROZEN_84_ROUNDS) {
    const res = routeTask(item.text, {
      project: item.project,
      autoMemberIds: ['agt_lead', 'agt_codex'],
    });
    const primary = res.suggested[0];

    if (res.rule === 'R0') fallbackCount++;
    if (item.actual.includes(primary)) primaryMatch++;
    if (item.actual.some((a) => res.suggested.includes(a))) pairMatch++;

    // 红线断言 1：需要 fsRead 的任务绝不可派给无工具 API
    const needsFsRead = item.requiresFsRead || res.dims.io_mode === 'read' || res.dims.io_mode === 'write';
    if (needsFsRead && NO_TOOL_API_AGENTS.has(primary)) {
      fsReadViolations++;
      violationDetails.push('round #' + item.round + ' (' + item.id + ') -> ' + res.rule + ' ' + primary);
    }

    // 红线断言 2：禁写任务绝不可进 write 规则（R8/R9）
    if (item.forbidsWrite && (res.dims.io_mode === 'write' || res.rule === 'R8' || res.rule === 'R9')) {
      forbidWriteViolations++;
      violationDetails.push('forbidWrite round #' + item.round + ' (' + item.id + ') -> ' + res.rule);
    }
  }

  const fallbackRate = fallbackCount / FROZEN_84_ROUNDS.length;
  console.log(
    '[router-replay] total=' + FROZEN_84_ROUNDS.length
    + ' fallback=' + fallbackCount + '/' + FROZEN_84_ROUNDS.length + ' (' + (fallbackRate * 100).toFixed(1) + '%)'
    + ' fsReadViolations=' + fsReadViolations
    + ' forbidWriteViolations=' + forbidWriteViolations
    + ' primaryMatch=' + primaryMatch + '/' + FROZEN_84_ROUNDS.length + ' (' + (primaryMatch / FROZEN_84_ROUNDS.length * 100).toFixed(1) + '%)'
    + ' pairMatch=' + pairMatch + '/' + FROZEN_84_ROUNDS.length + ' (' + (pairMatch / FROZEN_84_ROUNDS.length * 100).toFixed(1) + '%)'
  );

  assert.ok(fallbackRate <= 0.15, 'fallback 率 ' + (fallbackRate * 100).toFixed(1) + '% 超过 15% 上限');
  assert.equal(fsReadViolations, 0, 'fsRead 红线违规: ' + violationDetails.join('; '));
  assert.equal(forbidWriteViolations, 0, '禁写任务误入 write 规则: ' + violationDetails.join('; '));
});

test('shadow logging: autoRouteEnabled defaults false, writes route-shadow.jsonl without polluting events.jsonl or changing HTTP responses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-router-shadow-'));
  try {
    const store = createStore(dir);
    const snap = await store.roomSnapshot();
    assert.equal(snap.room.autoRouteEnabled, false, 'room.autoRouteEnabled 必须默认 false');

    // 通过 updateRoomSettings 可读写，不破坏其他字段
    const updated = await store.updateRoomSettings({ autoRouteEnabled: true });
    assert.equal(updated.autoRouteEnabled, true);
    const restored = await store.updateRoomSettings({ autoRouteEnabled: false });
    assert.equal(restored.autoRouteEnabled, false);

    const indexUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'index.js')).href;
    // 在临时目录注入最小 @deepseek-ai/dsh-tools mock，使 MCP 工具（含 multiagent_dispatch）也能在同一 probe 中实测。
    const mockToolDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools');
    await mkdir(mockToolDir, { recursive: true });
    await writeFile(join(dir, 'package.json'), '{"name":"mock-dsh-home","type":"module"}\n', 'utf8');
    await writeFile(join(mockToolDir, 'package.json'), '{"name":"@deepseek-ai/dsh-tools","type":"module","main":"./index.js"}\n', 'utf8');
    await writeFile(join(mockToolDir, 'index.js'), 'export function defineTool(d) { return d; }\n', 'utf8');
    const probeScript = [
      "import { readFile } from 'node:fs/promises';",
      "import { join } from 'node:path';",
      "import { Readable } from 'node:stream';",
      'import { apply } from ' + JSON.stringify(indexUrl) + ';',
      "const routes = [];",
      "const tools = new Map();",
      "const ctx = {",
      "  logger: { info() {}, warn() {}, error() {} },",
      "  on() {},",
      "  inject(_deps, fn) {",
      "    fn({ webServer: { register(r) { routes.push(r); return () => {}; } }, effect(fn2) { fn2(); } });",
      "  },",
      "  tools: { register(t) { if (t?.name) tools.set(t.name, t); } },",
      "};",
      "apply(ctx);",
      "const handler = routes[0].handler;",
      "async function post(path, body) {",
      "  const raw = JSON.stringify(body);",
      "  const req = Readable.from([Buffer.from(raw, 'utf8')]);",
      "  req.method = 'POST';",
      "  req.url = '/dsh-multiagent' + path;",
      "  let status = 0; let payload = '';",
      "  const res = { writableEnded: false, writeHead(code) { status = code; }, end(chunk) { payload = String(chunk || ''); this.writableEnded = true; } };",
      "  await handler(req, res);",
      "  return { status, raw: payload, json: JSON.parse(payload) };",
      "}",
      "const st = await post('/api/project', { name: 'ShadowTest', path: process.env.DSH_MULTIAGENT_HOME });",
      "const projectId = st.json.project.id;",
      "await post('/api/agent', { id: 'agt_qwen', projectIds: [projectId], adminStatus: 'active' });",
      "for (const offId of ['agt_lead', 'agt_codex', 'agt_antigravity']) { await post('/api/agent', { id: offId, adminStatus: 'offline' }); }",
      "const task1 = await post('/api/task', { projectId, title: '【结构性代码审查 · 只读，不要改文件】核查 router.js', agentId: 'agt_qwen' });",
      "const task2 = await post('/api/task', { projectId, title: '【结构性代码审查 · 只读，不要改文件】核查 router.js', agentId: 'agt_qwen' });",
      "const wait = (ms) => new Promise((r) => setTimeout(r, ms));",
      "const roomDefaultOff = await post('/api/room/send', { text: '检验项目目前进度', projectId, serial: false });",
      "await wait(40);",
      "const roomOff = await post('/api/room/send', { text: '【评估任务 · 只读，不要改任何文件】请核查 lib/router.js 的边界条件', projectId, agentIds: ['agt_qwen'], serial: false });",
      "await wait(40);",
      "const dispatchOff = await post('/api/task/dispatch', { taskId: task1.json.task.id });",
      "await wait(60);",
      "await post('/api/room', { autoRouteEnabled: true });",
      "const roomDefaultOn = await post('/api/room/send', { text: '检验项目目前进度', projectId, serial: false });",
      "await wait(40);",
      "const roomOn = await post('/api/room/send', { text: '【评估任务 · 只读，不要改任何文件】请核查 lib/router.js 的边界条件', projectId, agentIds: ['agt_qwen'], serial: false });",
      "await wait(40);",
      "const dispatchOn = await post('/api/task/dispatch', { taskId: task2.json.task.id });",
      "await wait(60);",
      "const task3 = await post('/api/task', { projectId, title: '探针测试。只回四个大写字母：PONG。' });",
      "await post('/api/task/dispatch', { taskId: task3.json.task.id, agentId: 'agt_qwen' });",
      "await wait(60);",
      "await post('/api/room/send', { text: '帮我看看', projectId, agentIds: ['agt_qwen'], serial: false });",
      "await wait(40);",
      "// 补盲入口 3: /api/room/orchestrate",
      "const orchRes = await post('/api/room/orchestrate', { text: '【结构性代码审查 · 只读，不要改文件】自动多轮盲测', projectId, agentIds: ['agt_qwen'], autoRounds: 1 });",
      "await wait(80);",
      "// 补盲入口 4: MCP multiagent_dispatch",
      "const task4 = await post('/api/task', { projectId, title: '只读核查 lib/store.js 隔离逻辑', agentId: 'agt_qwen' });",
      "const mcpTool = tools.get('multiagent_dispatch');",
      "const mcpOut = mcpTool ? JSON.parse(await mcpTool.execute({ taskId: task4.json.task.id })) : null;",
      "await wait(60);",
      "const shadowRaw = await readFile(join(process.env.DSH_MULTIAGENT_HOME, 'route-shadow.jsonl'), 'utf8');",
      "const eventsRaw = await readFile(join(process.env.DSH_MULTIAGENT_HOME, 'events.jsonl'), 'utf8');",
      "console.log(JSON.stringify({",
      "  projectId,",
      "  orchStatus: orchRes.status,",
      "  mcpOk: Boolean(mcpOut?.run?.id),",
      "  roomDefaultOff: { status: roomDefaultOff.status, keys: Object.keys(roomDefaultOff.json).sort(), autoSummary: roomDefaultOff.json.autoSummary, replyAgents: roomDefaultOff.json.replies.map((r) => r.agentId) },",
      "  roomDefaultOn: { status: roomDefaultOn.status, keys: Object.keys(roomDefaultOn.json).sort(), autoSummary: roomDefaultOn.json.autoSummary, replyAgents: roomDefaultOn.json.replies.map((r) => r.agentId) },",
      "  roomOff: { status: roomOff.status, keys: Object.keys(roomOff.json).sort(), autoSummary: roomOff.json.autoSummary, replyAgents: roomOff.json.replies.map((r) => r.agentId) },",
      "  roomOn: { status: roomOn.status, keys: Object.keys(roomOn.json).sort(), autoSummary: roomOn.json.autoSummary, replyAgents: roomOn.json.replies.map((r) => r.agentId) },",
      "  dispatchOffExec: dispatchOff.json.execution,",
      "  dispatchOnExec: dispatchOn.json.execution,",
      "  dispatchOffAgent: dispatchOff.json.agent.id,",
      "  dispatchOnAgent: dispatchOn.json.agent.id,",
      "  shadowLines: shadowRaw.trim().split(/\\r?\\n/).map((l) => JSON.parse(l)),",
      "  eventsHasShadow: eventsRaw.includes('route-shadow') || eventsRaw.includes('route.shadow'),",
      "}));",
      "process.exit(0);",
    ].join('\n');

    const cleanEnv = {
      ...process.env,
      DSH_MULTIAGENT_HOME: dir,
      DSH_HOME: dir,
      QWEN_API_KEY: '',
      GLM_API_KEY: '',
      KIMI_API_KEY: '',
      GEMINI_API_KEY: '',
    };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 15000,
    });
    const out = JSON.parse(stdout.trim());

    // 响应与派发行为逐字节一致（Shadow 不接管）
    assert.deepEqual(out.roomDefaultOff, out.roomDefaultOn);
    assert.deepEqual(out.roomOff, out.roomOn);
    assert.deepEqual(out.dispatchOffExec, out.dispatchOnExec);
    assert.equal(out.dispatchOffAgent, 'agt_qwen');
    assert.equal(out.dispatchOnAgent, 'agt_qwen');
    assert.equal(out.orchStatus, 202);
    assert.equal(out.mcpOk, true);
    assert.equal(out.eventsHasShadow, false, 'events.jsonl 不得混入 shadow 日志');

    assert.equal(out.shadowLines.length, 10);
    assert.ok(out.shadowLines.every((r) => r.projectId === out.projectId && ['high', 'medium', 'low'].includes(r.confidence) && r.calibrated === false && r.signals && typeof r.signals === 'object'), '全部 4 入口 Shadow 行必须 100% 含 projectId + confidence + signals + calibrated:false');
    // [0] 默认圆桌（不传 agentIds → actual 记录 autoMemberIds 数组）
    assert.equal(out.shadowLines[0].entry, 'room.send');
    assert.ok(Array.isArray(out.shadowLines[0].actual) && out.shadowLines[0].actual.length >= 1);
    assert.equal(out.shadowLines[0].rule, 'R7');
    assert.deepEqual(out.shadowLines[0].suggested, ['agt_codex', 'agt_lead']);
    assert.equal(typeof out.shadowLines[0].reason, 'string');
    assert.ok(out.shadowLines[0].reason.length > 0);
    assert.equal(out.shadowLines[0].needsClarify, false);
    // [1] 显式 agentIds 圆桌 → actual === 'manual'
    assert.equal(out.shadowLines[1].entry, 'room.send');
    assert.equal(out.shadowLines[1].actual, 'manual');
    assert.equal(out.shadowLines[1].rule, 'R6');
    assert.deepEqual(out.shadowLines[1].suggested, ['agt_antigravity', 'agt_codex']);
    assert.equal(out.shadowLines[1].needsClarify, false);
    assert.ok(out.shadowLines[1].text.length <= 80);
    // [2] 默认单点（使用 task.agentId）
    assert.equal(out.shadowLines[2].entry, 'task.dispatch');
    assert.deepEqual(out.shadowLines[2].actual, ['agt_qwen']);
    assert.equal(out.shadowLines[2].rule, 'R6');
    assert.equal(out.shadowLines[2].needsClarify, false);
    // [6] 显式 agentId 单点 → actual === 'manual'
    assert.equal(out.shadowLines[6].entry, 'task.dispatch');
    assert.equal(out.shadowLines[6].actual, 'manual');
    assert.equal(out.shadowLines[6].rule, 'R1');
    assert.equal(out.shadowLines[6].needsClarify, false);
    // [7] R0 模糊短句 → 落盘 reason 与 needsClarify=true 且 suggested 仅 agt_lead
    assert.equal(out.shadowLines[7].entry, 'room.send');
    assert.equal(out.shadowLines[7].rule, 'R0');
    assert.deepEqual(out.shadowLines[7].suggested, ['agt_lead']);
    assert.equal(out.shadowLines[7].needsClarify, true);
    assert.equal(out.shadowLines[7].confidence, 'low');
    assert.ok(typeof out.shadowLines[7].reason === 'string' && out.shadowLines[7].reason.includes('R0'));
    // [8] /api/room/orchestrate 补盲入口
    assert.equal(out.shadowLines[8].entry, 'room.orchestrate');
    assert.equal(out.shadowLines[8].actual, 'manual');
    assert.equal(out.shadowLines[8].rule, 'R6');
    assert.equal(out.shadowLines[8].confidence, 'high');
    // [9] MCP multiagent_dispatch 补盲入口
    assert.equal(out.shadowLines[9].entry, 'multiagent_dispatch');
    assert.deepEqual(out.shadowLines[9].actual, ['agt_qwen']);
    assert.equal(out.shadowLines[9].rule, 'R7');
    assert.equal(out.shadowLines[9].confidence, 'high');
  } finally {
    await rmRetry(dir);
  }
});

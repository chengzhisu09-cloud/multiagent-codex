/**
 * 多 Agent 协同看板与会议室持久化存储（lib/store.js）。
 * createStore 内部按职责分为四个分区（共享 cache / writeChain / mutate 闭包，不拆文件以守住事务原子性）：
 *   - 分区 1/4 持久化：ensure / load / save / ensureProjectLogs / appendProjectLog / event / mutate / reconcileOnStartup
 *   - 分区 2/4 看板 CRUD：upsertProject / upsertPhase / buildProposalRecord / createProposal / decideProposal / upsertAgent / createTask / updateTask / dispatchTask / finishRun / createHandoff / updateHandoff
 *   - 分区 3/4 会议室：setRoomRun / appendRoomMessage / appendRoomMessages / updateRoomMessage / completeRoomMessage / replyRoomMessage / setRoomMembers / setRoomHost / updateRoomSettings / summarizeRoom / recallMessages / archiveOldMessages
 *   - 分区 4/4 派生视图：snapshot / summary / roomSnapshot / roomMessagesTail / roomAttention / shouldSummarizeRoom
 */
import { readFile, writeFile, mkdir, appendFile, rename, access, copyFile, unlink, readdir, stat, open } from 'node:fs/promises';
import { statSync, readFileSync as readFileSyncFs , existsSync } from 'node:fs';
import { join, resolve, isAbsolute, dirname } from 'node:path';
import { homedir } from 'node:os';
// MARK:remove-unused-import — 删除未使用的 createHash 导入。
// MARK:prompt-digest — P1-5 非桥接消息不再持久化 50KB prompt，重新引入 createHash 仅存摘要与字节数。
import { randomUUID, createHash } from 'node:crypto';
// MARK:room-archive — 用于超过 30 天的归档 .jsonl 文件 gzip 压缩。
import { gzipSync } from 'node:zlib';

// MARK:redline — 只读原始字节，分块计算摘要，避免整库载入或打开 SQLite 会话。
import { openSync, fstatSync, readSync, closeSync } from 'node:fs';

export function readRedlineBaseline() {
  const root = process.env.QQ_BRIDGE_ROOT || 'D:\\qq-bridge';
  const buffer = Buffer.allocUnsafe(256 * 1024);
  return ['dsh/agent-presets/qq-chat-v2/agent.cordis.yml', 'data/self/views.json', 'state/memory.db'].map(rel => {
    let fd;
    try {
      fd = openSync(join(root, rel), 'r');
      const { size, mtimeMs } = fstatSync(fd);
      const hash = createHash('sha256');
      let n;
      while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, n));
      }
      return { rel, exists: true, size, mtimeMs, sha256: hash.digest('hex') };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { rel, exists: false, size: null, mtimeMs: null, sha256: null };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

export const TASK_STATUS = ['backlog', 'ready', 'running', 'review', 'done', 'blocked'];
// MARK:run-status-loop-broken — 对齐会议室消息的 loop_broken 状态，让死循环熔断的 run 在任务看板上可落盘。
export const RUN_STATUS = ['queued', 'running', 'done', 'failed', 'cancelled', 'loop_broken'];
export const HANDOFF_STATUS = ['offered', 'accepted', 'working', 'blocked', 'done', 'expired'];

// MARK:queued-stale-ttl — agent.status 是派生值：判断"这个 agent 现在忙不忙"要看有没有活跃 run。
// 活跃 = 正在跑(running) 或 刚排上队(fresh queued)。
// 但 queued 只是排队、未必真被执行：派活方没跟进、进程重启丢队列，run 会永远停在 queued。
// 原来把任何 queued 都算活跃 —— 一条滞留的 queued 会让 agent 永远回不到 idle，
// 而且 finishRun 每次都会看到它，形成自我强化的死锁。加 TTL 把"真排队"和"僵尸"分开。
const QUEUED_STALE_MS = 30 * 60 * 1000;
const isActiveRun = (r) => {
  if (!r) return false;
  if (r.status === 'running') return true;
  if (r.status !== 'queued') return false;
  const t = Date.parse(r.updatedAt || r.createdAt || '');
  return Number.isFinite(t) && Date.now() - t < QUEUED_STALE_MS;
};

// MARK:agent-admin-status — 一个字段混两种语义是死锁的根源：
//   idle/running 由 runs 决定（秒级变化，天然是派生）
//   offline/disabled/archived 是人手动设的（月级，必须存盘）
// 现在拆开：adminStatus 存盘只放人工态；status 不存盘，出口处按 runs 算。
const ADMIN_STATUSES = ['active', 'offline', 'disabled', 'archived'];
const deriveAgentStatus = (s, a) => {
  if (!a) return 'idle';
  const admin = ADMIN_STATUSES.includes(a.adminStatus)
    ? a.adminStatus
    : (ADMIN_STATUSES.includes(a.status) && a.status !== 'active' ? a.status : 'active');
  if (admin !== 'active') return admin;
  const busy = (s.runs || []).some((r) => r.agentId === a.id && isActiveRun(r));
  return busy ? 'running' : 'idle';
};


const now = () => new Date().toISOString();
const short = (prefix) => prefix + '_' + randomUUID().slice(0, 8);
const asText = (v, max = 20000) => String(v == null ? '' : v).slice(0, max);

// MARK:log-guard — 跑测试时若没显式指定日志目录，拒绝落到真实生产目录。
// 背景：这个缺口存在期间，每跑一次测试就往 D:\work-0\工程日志\projects 写一个测试工程日志，
// 累积了 4342 个垃圾文件（3.4 MB），还把 新桥-prj_xinqiao.jsonl 从 ~70 行写到 4079 行。
// 已有的 test/_log-isolation.mjs 用 --import 预加载能防住，但「裸跑 node --test 也要安全」是硬要求，
// 所以这里再加一道运行期护栏：检测到测试上下文且没设环境变量，直接抛错而不是静默写生产目录。
const __isUnderTest = !!(process.env.NODE_TEST_CONTEXT || process.env.NODE_TEST_WORKER_ID);
if (__isUnderTest && !process.env.DSH_MULTIAGENT_LOG_DIR) {
  throw new Error(
    '[dsh-multiagent] 检测到测试上下文但未设置 DSH_MULTIAGENT_LOG_DIR。' +
    '拒绝写入真实工程日志目录。请用 npm test（已带 --import test/_log-isolation.mjs），' +
    '或在测试里显式设置该环境变量。'
  );
}
const LOG_ROOT = process.env.DSH_MULTIAGENT_LOG_DIR || (process.platform === 'win32'
  ? 'D:\\work-0\\工程日志\\projects'
  : join(homedir(), 'engineering-logs'));

const safeLogName = (name) => String(name || 'project')
  .replace(/[^\w\u4e00-\u9fa5.-]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 60) || 'project';

// MARK:project-hash-dir — 每个工程一个哈希目录，检索/归档/删除都从目录层面隔离，
// 不依赖代码过滤正确性。sha256(projectId) 前 12 位，碰撞概率可忽略。
// 迁移：老文件在 LOG_ROOT 平铺，新文件写 LOG_ROOT/<hash12>/<name>-<id>.jsonl；
// logPathFor 先看 hash 目录里有没有，没有再回落到平铺（向后兼容，不用一次性迁移）。
const projectHash = (id) => createHash('sha256').update(String(id || '')).digest('hex').slice(0, 12);

// MARK:hash-priority — hash 目录优先于 project.logPath 字段。
// 起因：清空 state.json 的 logPath 会被 DSH 内存 cache 写回（实测两次重启后 10/10 全部复活），
// 所以不能靠「改字段」迁移，必须让路径解析本身无视旧字段。
// 规则：① <hash12>/ 下有文件 → 用它；② <hash12>/ 目录存在 → 用它；③ 否则才看 logPath / 平铺。
const logPathFor = (project) => {
  const name = safeLogName(project.name) + '-' + project.id + '.jsonl';
  const hashed = join(LOG_ROOT, projectHash(project.id), name);
  try {
    if (existsSync(hashed)) return hashed;
    if (existsSync(dirname(hashed))) return hashed;
  } catch {}
  if (project.logPath) return project.logPath;
  const flat = join(LOG_ROOT, name);
  try { if (existsSync(flat)) return flat; } catch {}
  return hashed;
};

// MARK:slim-messages — prompt 字段占 /api/room 响应体积的 76%（实测 129KB/179KB），
// 但会议室消息渲染根本用不到它：前端 roomMessagesHtml 不输出 data-prompt，
// 那些 [data-prompt] 绑定早就是死代码。统一剥掉，实测 196KB → 约 67KB。
// 需要原文提示词时走单条查询，不要塞进列表响应。
function slimMsg(m) {
  if (!m || typeof m !== 'object') return m;
  const { prompt, ...rest } = m;
  return rest;
}

// MARK:semantic-recall — 本地零依赖的「近似语义」检索：字符 n-gram + TF-IDF + 余弦。
// 为什么不用真 embedding：插件不能引 npm 包，也不能在出 prompt 的主路径上调网络或模型，
// 必须毫秒级、离线。n-gram 对中文的效果接近关键词召回，抓不住同义改写，但能把
// 「几十条之前讨论过同一个文件/同一个模块」的消息捞回来，这正是截断丢得最多的那部分。
// 切词规则：
//   · 连续 CJK 串 → 2-gram + 3-gram（单字区分度太低，不收；长度为 1 的串保留单字）
//   · 拉丁字母/数字/下划线/点/连字符 → 小写整词（≥2 个字符），另把 a_b / a.b / a-b 拆开的子词也收一份
// 打分：tf 用 1+ln(count) 抑制长消息刷词；idf = ln((N+1)/(df+1)) + 1（平滑，避免 0）。
// MARK:recall-index-head-tail — 单条超 4000 字时取头 2000 + 尾 2000 索引，兼顾开头结论与结尾 @点名/遗留；
// 用 \n 分隔防边界字符粘连造出假 n-gram。
// MARK:l1-normalize — Engram 迁移：仅取 NFKC 字符归一 + 工程同义词微表 + 精确路径权重优先（不引素数哈希）。
// 原因：全半角兼容字符与中英工程同义改写（如「单测」vs「test」）会漏召回，而精确路径名应压过泛词模糊匹配。
const RECALL_INDEX_CHARS = 4000;
const RECALL_CJK = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const RECALL_WORD = /[a-z0-9][a-z0-9_.\-]*[a-z0-9]|[a-z0-9]{2,}/g;
const RECALL_PATH = /(?:[a-z]:[\\/])?(?:[\w.\-\u4e00-\u9fa5]+[\\/])+[\w.\-\u4e00-\u9fa5]+(?:\.[a-z0-9]{1,8})?|\b[\w\-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|yml|yaml|jsonl|py|sh|ps1)\b/g;
const RECALL_STOP = new Set(['the', 'and', 'for', 'are', 'is', 'to', 'of', 'in', 'on', 'it', 'be', 'or', 'an', 'as', 'at', 'by', 'we', 'this', 'that', 'with']);
const RECALL_SYNONYMS = Object.freeze([
  { canon: '__syn:test', ascii: ['test', 'tests', 'spec'], cjk: ['单测', '单元测试', '测试'] },
  { canon: '__syn:plugin', ascii: ['plugin', 'extension'], cjk: ['插件', '扩展'] },
  { canon: '__syn:bridge', ascii: ['bridge', 'vscode-mcp', 'mcp-bridge'], cjk: ['编辑器桥', '桥接'], regex: /(?<![新旧])桥/ },
  { canon: '__syn:audit', ascii: ['audit', 'host-audit'], cjk: ['假跑', '幻觉审计', '宿主审计'] },
  { canon: '__syn:room', ascii: ['room'], cjk: ['会议室', '圆桌', '作战室'] },
  { canon: '__syn:dispatch', ascii: ['dispatch'], cjk: ['派活', '派发', '分发'] },
  { canon: '__syn:handoff', ascii: ['handoff'], cjk: ['交接', '移交'] },
  { canon: '__syn:rollback', ascii: ['rollback'], cjk: ['回滚', '退回', '撤销', '恢复'] },
  { canon: '__syn:recall', ascii: ['recall'], cjk: ['召回', '检索', '捞回'] },
  { canon: '__syn:shadow', ascii: ['shadow', 'route-shadow'], cjk: ['影子', '观测', '盲测'] },
  { canon: '__syn:timeout', ascii: ['timeout'], cjk: ['超时', '卡死', '僵死'] },
  { canon: '__syn:lock', ascii: ['lock', 'roomlock'], cjk: ['抢锁', '互斥', '加锁'] },
  { canon: '__syn:isolate', ascii: ['isolate', 'isolation'], cjk: ['隔离', '串线', '污染'] },
  { canon: '__syn:prompt', ascii: ['prompt'], cjk: ['提示词', '上下文'] },
  { canon: '__syn:lease', ascii: ['lease', 'writepolicy'], cjk: ['租约', '权限闸', '鉴权'] },
  { canon: '__syn:proposal', ascii: ['proposal'], cjk: ['提案', '升级建议'] },
]);

export function recallTerms(raw, opts = {}) {
  const tf = new Map();
  const add = (t, weight = 1) => tf.set(t, (tf.get(t) || 0) + weight);
  const rawStr = String(raw == null ? '' : raw);
  const half = RECALL_INDEX_CHARS >> 1;
  const indexed = rawStr.length > RECALL_INDEX_CHARS
    ? rawStr.slice(0, half) + '\n' + rawStr.slice(-half)
    : rawStr;
  const useNorm = opts?.normalize !== false;
  const s = (useNorm ? indexed.normalize('NFKC').replace(/[^\S\n]+/g, ' ') : indexed).toLowerCase();
  if (useNorm) {
    // 精确路径优先：命中相对/绝对路径或带扩展名文件时按较高权重加桶，压过泛词汇模糊命中。
    for (const m of s.matchAll(RECALL_PATH)) {
      const normPath = m[0].replace(/\\/g, '/').replace(/[.,:;!?]+$/, '');
      if (normPath.length < 3) continue;
      add('__path:' + normPath, 4);
      add(normPath, 3);
      const parts = normPath.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const tail2 = parts.slice(-2).join('/');
        add('__path:' + tail2, 3);
      }
      const base = parts[parts.length - 1];
      if (base && base.includes('.')) add('__path:' + base, 2);
    }
  }
  for (const m of s.matchAll(RECALL_CJK)) {
    const run = m[0];
    if (run.length === 1) { add(run); continue; }
    for (let i = 0; i + 2 <= run.length; i++) add(run.slice(i, i + 2));
    for (let i = 0; i + 3 <= run.length; i++) add(run.slice(i, i + 3));
  }
  const wordSet = new Set();
  for (const m of s.matchAll(RECALL_WORD)) {
    const w = m[0];
    if (!RECALL_STOP.has(w)) {
      add(w);
      wordSet.add(w);
    }
    if (/[_.\-]/.test(w)) {
      for (const part of w.split(/[_.\-]+/)) {
        if (part.length >= 2 && part !== w && !RECALL_STOP.has(part)) {
          add(part);
          wordSet.add(part);
        }
      }
    }
  }
  if (useNorm) {
    for (const grp of RECALL_SYNONYMS) {
      const hitAscii = grp.ascii.some((w) => wordSet.has(w));
      const hitCjk = grp.cjk.some((c) => s.includes(c));
      const hitRe = grp.regex ? grp.regex.test(s) : false;
      if (hitAscii || hitCjk || hitRe) add(grp.canon, 1);
    }
  }
  return tf;
}

// MARK:semantic-recall — 纯函数：给定消息数组与查询，返回 [{ msg, score }]（score 降序，同分按时间新→旧）。
// tfCache 可选（Map<id, { text, normalize, tf }>）：消息正文与归一开关不变就复用切词结果，idf 每次按当前集合现算
// （300 条上限下 df 合并是亚毫秒级，懒算即可，不必维护增量）。
export function rankRecall(messages, query, { limit = 8, minScore = 0.05, tfCache = null, normalize = true } = {}) {
  const normFlag = normalize !== false;
  const q = recallTerms(query, { normalize: normFlag });
  if (!q.size || !Array.isArray(messages) || !messages.length) return [];
  const docs = [];
  const df = new Map();
  for (const m of messages) {
    const body = String(m?.text || '');
    if (!body.trim()) continue;
    let tf;
    const hit = tfCache && m.id ? tfCache.get(m.id) : null;
    if (hit && hit.text === body && hit.normalize === normFlag) tf = hit.tf;
    else {
      tf = recallTerms(body, { normalize: normFlag });
      if (tfCache && m.id) tfCache.set(m.id, { text: body, normalize: normFlag, tf });
    }
    if (!tf.size) continue;
    docs.push({ m, tf });
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  const N = docs.length;
  if (!N) return [];
  const idf = (t) => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1;
  const w = (c) => 1 + Math.log(c);
  let qNorm = 0;
  const qVec = [];
  for (const [t, c] of q) {
    const v = w(c) * idf(t);
    qNorm += v * v;
    if (df.has(t)) qVec.push([t, v]);
  }
  qNorm = Math.sqrt(qNorm);
  if (!qVec.length || !qNorm) return [];
  const out = [];
  for (let i = 0; i < docs.length; i++) {
    const { m, tf } = docs[i];
    let dot = 0;
    for (const [t, qv] of qVec) {
      const c = tf.get(t);
      if (c) dot += qv * w(c) * idf(t);
    }
    if (!dot) continue;
    let dNorm = 0;
    for (const [t, c] of tf) { const v = w(c) * idf(t); dNorm += v * v; }
    const score = dot / (qNorm * Math.sqrt(dNorm));
    if (score >= minScore) out.push({ m, score, i });
  }
  out.sort((a, b) => (b.score - a.score) || (b.i - a.i));
  return out.slice(0, Math.max(1, Math.min(50, Number(limit) || 8))).map(({ m, score }) => ({ msg: m, score }));
}

export const RISK_PROTOCOL = [
  // MARK:risk-slim — 原版 11 行 433 字符，占了整个 prompt 的 20%，而它只是开工前的
  // 内部自查、默认不输出。压成 4 行保留全部语义（六项名称 + 红线 + 何时才交代），
  // 省下的预算留给真正要读的历史与任务。
  '【开工自查 · 内部用，不输出】',
  '六项：影响对象（人格/记忆/隔离/代码/运行时/文档，不确定按会碰处理）｜影响方式（读/写/迁移/注入/重算）｜最坏结果（漂移/丢失/串线/静默改写）｜回滚路径（备份+恢复命令+验证，没退路不开工）｜镜像模拟（前后差异）｜独立工程日志（只写本项目 logPath）。',
  '红线：不读写 agent.cordis.yml、views.json、memory.db（除明确授权）；先备份、preflight、hash check，异常立即回滚。',
  '只有真要改文件/动配置/跑命令时，才在末尾一两句交代影响与回滚；纯讨论直接给答案。',
].join('\n');

export function riskPreamble(project) {
  const path = project && project.id ? logPathFor(project) : '未绑定项目（先在会议室选择项目）';
  return RISK_PROTOCOL + '\n' + '本项目日志：' + path + '\n';
}

// MARK:pruned-2026-12-13 — 提供方类型枚举，零引用已删

// MARK:provider-capabilities — P0-1 显式能力声明（fsRead/fsWrite/shell），
// 取代按 kind 猜测：antigravity/codex/dsh 具备本地读写与 shell，gemini_agent 仅只读，gemini_web 与所有 api/app/web 均为 false。
export function defaultCapabilitiesFor(provider) {
  const id = provider?.id || '';
  if (id === 'antigravity' || id === 'codex' || id === 'dsh') {
    return { fsRead: true, fsWrite: true, shell: true };
  }
  // MARK:gemini-agent-caps — 显式特判只读审查权限（不特判则落入 kind==='cli' 全权限）
  if (id === 'gemini_agent' || provider?.cliStyle === 'gemini-agent') {
    return { fsRead: true, fsWrite: false, shell: false };
  }
  if (id === 'gemini_web' || provider?.cliStyle === 'gemini-web' || provider?.kind === 'api' || provider?.kind === 'app' || provider?.kind === 'web') {
    return { fsRead: false, fsWrite: false, shell: false };
  }
  const hasLocal = provider?.kind === 'cli' || provider?.kind === 'dsh';
  return { fsRead: hasLocal, fsWrite: hasLocal, shell: hasLocal };
}

// MARK:provider-defaults-dedup — 收敛 defaultProviders 与 ensureExtras 的重复 API provider 默认定义。
const NO_TOOL_CAPS = { fsRead: false, fsWrite: false, shell: false };
const READ_ONLY_TOOL_CAPS = { fsRead: true, fsWrite: false, shell: false };
const FULL_TOOL_CAPS = { fsRead: true, fsWrite: true, shell: true };
// MARK:tool-model-config — API / CLI provider 可选 toolModel / toolModelEnv 字段，默认空（空 = 不启用，行为与原版一致）。
const API_PROVIDER_DEFAULTS = [
  { id: 'qwen', name: 'Qwen', kind: 'api', role: 'researcher', capabilities: { ...NO_TOOL_CAPS }, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'QWEN_API_KEY', modelEnv: 'QWEN_MODEL', model: 'qwen-flash', toolModel: '', toolModelEnv: '', maxTokens: 800, temperature: 0.4, dailyTokenLimit: 200000, status: 'unconfigured', description: 'Qwen API：中文研究、低成本评审、视觉/embedding 扩展' },
  { id: 'glm', name: 'GLM', kind: 'api', role: 'architect', capabilities: { ...NO_TOOL_CAPS }, baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'GLM_API_KEY', modelEnv: 'GLM_MODEL', model: 'glm-4.5-air', toolModel: '', toolModelEnv: '', maxTokens: 2400, temperature: 0.4, dailyTokenLimit: 150000, status: 'unconfigured', description: 'GLM API：中文推理、架构/风险审查、工具调用备选' },
  { id: 'kimi', name: 'Kimi', kind: 'api', role: 'researcher', capabilities: { ...NO_TOOL_CAPS }, baseUrl: 'https://api.moonshot.cn/v1', apiKeyEnv: 'KIMI_API_KEY', modelEnv: 'KIMI_MODEL', model: 'kimi-k3', toolModel: '', toolModelEnv: '', maxTokens: 2400, temperature: 1, reasoningEffort: 'low', dailyTokenLimit: 50000, status: 'unconfigured', description: 'Kimi API：长上下文、跨文件研究、长程编程辅助' },
  // MARK:gemini-api-provider — Gemini 桌面客户端在 app.asar 里硬编码了调试参数黑名单
  // （remote-debugging-port / inspect / proxy-server 等），CDP、Playwright、CLI-Anything
  // browser harness 三条路全被主动拒启；gemini CLI 的个人 OAuth 也已停服。
  // 唯一干净通道 = AI Studio API key；Gemini 提供 OpenAI 兼容端点，复用 runApiProvider 零改动。
  { id: 'gemini_api', name: 'Gemini API', kind: 'api', role: 'researcher', capabilities: { ...NO_TOOL_CAPS }, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'GEMINI_API_KEY', modelEnv: 'GEMINI_MODEL', model: 'gemini-2.5-flash', toolModel: '', toolModelEnv: '', maxTokens: 2400, temperature: 0.7, dailyTokenLimit: 150000, status: 'unconfigured', description: 'Gemini API（OpenAI 兼容端点）：走 Gemini 客户端账号的 AI Studio 额度，不碰 GUI、不碰被封的调试口' },
];

function defaultProviders() {
  const t = now();
  const local = join(homedir(), 'AppData', 'Local');
  return [
    { id: 'codex', name: 'Codex', kind: 'cli', role: 'builder', capabilities: { ...FULL_TOOL_CAPS }, command: join(homedir(), '.pnpm-global', 'bin', 'codex.CMD'), toolModel: '', toolModelEnv: '', status: 'ready', description: '本机 Codex CLI：实现、重构、测试、落地 diff', createdAt: t, updatedAt: t },
    { id: 'gemini', name: 'Gemini', kind: 'app', role: 'researcher', capabilities: { ...NO_TOOL_CAPS }, appPath: join(local, 'Google', 'Gemini', 'app-1.21.1', 'Gemini.exe'), status: 'bridge', description: 'Gemini 桌面端：长上下文、资料整理、备选方案', createdAt: t, updatedAt: t },
    { id: 'antigravity', name: 'Antigravity', kind: 'cli', role: 'architect', capabilities: { ...FULL_TOOL_CAPS }, command: join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'), cliStyle: 'agy', model: 'gemini-4-carbon-medium', toolModel: '', toolModelEnv: '', timeoutMs: 900000, status: 'ready', description: 'Antigravity CLI (agy)：默认 Carbon Medium 省成本，硬活由 lead 升 Neon；含 Orchestrator / Claude 5.5', createdAt: t, updatedAt: t },
    { id: 'muse', name: 'Muse', kind: 'web', role: 'external', capabilities: { ...NO_TOOL_CAPS }, url: 'https://muse.ai/', status: 'bridge', description: 'Meta Muse：外部视角、创意、跨域联想', createdAt: t, updatedAt: t },
    ...API_PROVIDER_DEFAULTS.map((d) => ({ ...d, capabilities: { ...d.capabilities }, createdAt: t, updatedAt: t })),
    { id: 'dsh', name: 'DSH lead', kind: 'dsh', role: 'lead', capabilities: { ...FULL_TOOL_CAPS }, status: 'ready', description: '当前 DSH 主会话：协调、拆任务、验收、合并结论', createdAt: t, updatedAt: t },
  ];
}

// MARK:room-host — 统一判定房间当前主持人，取代散布的 agent.id === 'agt_lead' 硬编码。
export function getRoomHostId(room) {
  return room?.hostAgentId || (room?.memberAgentIds || [])[0] || 'agt_codex';
}

export function isRoomHost(room, agentId) {
  return agentId === getRoomHostId(room);
}

function defaultRoom() {
  const t = now();
  return {
    id: 'room_main', name: 'Codex 圆桌', description: '用户、DSH lead、Codex、Gemini、Antigravity、Muse 的圆桌讨论',
    // MARK:room-host — 动态主持人字段，默认 agt_lead 保持与原默认行为一致。
    hostAgentId: 'agt_codex',
    memberAgentIds: ['agt_codex', 'agt_lead', 'agt_qwen', 'agt_glm', 'agt_kimi'],
    autoMemberIds: ['agt_codex'],
    bridgeEnabled: false,
    // MARK:pruned-2026-12-13 — 工具模型开关默认值，零引用已删
    // MARK:route-shadow — 自动路由总开关，Shadow 阶段默认 false（仅记录 route-shadow.jsonl，不接管派发）。
    autoRouteEnabled: false,
    // MARK:l1-normalize / MARK:project-scoped-recall — Phase 1 L1 归一化与按工程隔离召回开关，默认 true（可热切换回滚）。
    l1NormalizeEnabled: true,
    projectScopedRecall: true,
    includeGlobalHistory: false,
    // MARK:l3-shared-base — Phase 2 L3 共享上下文底座开关（默认 false 随时切回旧路径）与 Pinned 知识索引卡开关（默认 false）。
    sharedContextBaseEnabled: false,
    pinnedKbCardEnabled: false,
    // MARK:ctx-trim — 会议室上下文预算：条数 / 单条字符 / lead 专用条数。
    // 每轮每个 agent 都会重发一遍历史，这三项直接决定重复成本。
    // MARK:ctx-trim-p1 — P1-2 收紧默认历史窗口 6→4，配合 system/总结过滤降低每轮重复 token。
    contextLimit: 4,
    contextMsgChars: 3000,
    // MARK:recall-decouple — 召回条目单独限 600，不再共用 contextMsgChars；recallTopK 8→5 控预算。
    recallMsgChars: 600,
    leadContextLimit: 4,
    // MARK:semantic-recall — 语义召回开关与参数。默认关闭：关着时 buildRoomPrompt 输出与改前逐字节一致。
    // 只按时间截最近 N 条，项目做久了早期的关键结论会掉出窗口，接手的 agent 看不到；
    // 打开后再按与 userText 的相似度从全部历史里补 top-K 条。
    // MARK:role-recall-default — 配合按 role 分流的语义检索，默认打开 semanticRecall；
    // 仍可通过 POST /api/room 或直接改 state.json 手动设回 false。
    semanticRecall: true,
    semanticRecallMigrated: true,
    recallTopK: 5,
    recallMinScore: 0.05,
    orch: null,
    messages: [],
    createdAt: t, updatedAt: t,
  };
}

// MARK:schema-version-migrations — 将原 244 行 ensureExtras 拆成两层：
// ① ensureStructure(s)：每次 load 都跑的幂等结构兜底（必需数组/默认 provider 与 agent/字段类型/唯一 logPath/adminStatus 不变量）；
// ② SCHEMA_MIGRATIONS：按 state.schemaVersion 顺序执行的一次性历史迁移（1..LATEST_SCHEMA_VERSION），跑过就不再重复执行或覆盖用户手改值。
const GEMINI_SLIM_DESC = 'Gemini 网页版（Edge CDP 自动化，无本地文件工具）：长上下文分析、资料整理、备选方案';

function ensureStructure(s) {
  let changed = false;
  if (!Array.isArray(s.providers) || s.providers.length === 0) { s.providers = defaultProviders(); changed = true; }
  if (!s.providers.some((p) => p.id === 'dsh')) {
    s.providers.push({ id: 'dsh', name: 'DSH lead', kind: 'dsh', role: 'lead', capabilities: { ...FULL_TOOL_CAPS }, status: 'ready', description: '当前 DSH 主会话：协调、拆任务、验收、合并结论', createdAt: now(), updatedAt: now() });
    changed = true;
  }
  for (const def of API_PROVIDER_DEFAULTS) {
    const existing = s.providers.find((p) => p.id === def.id);
    if (!existing) { s.providers.push({ ...def, capabilities: { ...def.capabilities }, createdAt: now(), updatedAt: now() }); changed = true; continue; }
    for (const key of ['role', 'baseUrl', 'apiKeyEnv', 'modelEnv', 'toolModel', 'toolModelEnv', 'temperature', 'reasoningEffort', 'dailyTokenLimit']) {
      if (existing[key] === undefined) { existing[key] = def[key]; changed = true; }
    }
  }
  // MARK:gemini-web-provider — Gemini 网页版通道（kind:'cli'），经 CDP 驱动 Edge 原生登录的 Gemini。
  if (!s.providers.some((pv) => pv.id === 'gemini_web')) {
    s.providers.push({
      id: 'gemini_web',
      name: 'Gemini Web',
      kind: 'cli',
      cliStyle: 'gemini-web',
      role: 'researcher',
      capabilities: { ...NO_TOOL_CAPS },
      command: process.execPath,
      scriptPath: 'D:/work-0/wrench/gemini-web.mjs',
      port: 9333,
      timeoutMs: 300000,
      model: 'gemini-web',
      toolModel: '',
      toolModelEnv: '',
      status: 'ready',
      description: 'Gemini 网页版（Edge CDP 驱动，AI Pro 账号）：一次调用约 13 秒。前置：带 --remote-debugging-port=9333 与 --user-data-dir=D:/work-0/edge-gemini-profile 的 Edge 常驻，且该 profile 已登录。',
      createdAt: now(),
      updatedAt: now(),
    });
    changed = true;
  }
  // MARK:gemini-agent-provider — Gemini 网页版只读审查 Agent 通道（kind:'cli'），仅开放 read_file/list_dir/grep，无写/shell 权限。
  if (!s.providers.some((pv) => pv.id === 'gemini_agent')) {
    s.providers.push({
      id: 'gemini_agent',
      name: 'Gemini Agent',
      kind: 'cli',
      cliStyle: 'gemini-agent',
      role: 'reviewer',
      capabilities: { ...READ_ONLY_TOOL_CAPS },
      command: process.execPath,
      scriptPath: 'D:/work-0/wrench/gemini-agent.mjs',
      workdir: 'D:\\work-0',
      port: 9333,
      timeoutMs: 180000,
      maxTurns: 6,
      model: 'gemini-agent',
      toolModel: '',
      toolModelEnv: '',
      status: 'ready',
      description: 'Gemini 网页版只读审查 Agent（Edge CDP，仅 read_file/list_dir/grep，无写/执行权限）：workdir 设 D:\\work-0 防路径误报，超时封顶 180s。',
      createdAt: now(),
      updatedAt: now(),
    });
    changed = true;
  }
  // MARK:provider-capabilities-backfill — P0-1 幂等补齐所有 provider 的 capabilities 字段。
  for (const pv of s.providers || []) {
    const defCap = defaultCapabilitiesFor(pv);
    if (!pv.capabilities || typeof pv.capabilities !== 'object') {
      pv.capabilities = defCap;
      changed = true;
    } else {
      for (const k of ['fsRead', 'fsWrite', 'shell']) {
        if (typeof pv.capabilities[k] !== 'boolean') {
          pv.capabilities[k] = defCap[k];
          changed = true;
        }
      }
    }
  }
  // MARK:tool-model-config-backfill — 幂等补齐 CLI/API provider 的 toolModel / toolModelEnv（默认空 = 不启用）。
  for (const pv of s.providers || []) {
    if (pv.kind === 'cli' || pv.kind === 'api') {
      if (pv.toolModel === undefined) { pv.toolModel = ''; changed = true; }
      if (pv.toolModelEnv === undefined) { pv.toolModelEnv = ''; changed = true; }
    }
  }
  if (!Array.isArray(s.rooms) || s.rooms.length === 0) { s.rooms = [defaultRoom()]; changed = true; }
  const t = now();
  const addAgent = (id, name, role, providerId, description, projectIds) => {
    if (s.agents.some((a) => a.id === id || a.name === name)) return;
    s.agents.push({ id, name, role, providerId, description, instructions: '', model: 'inherit', maxParallel: 1, projectIds, adminStatus: 'active', createdAt: t, updatedAt: t });
    changed = true;
  };
  const pids = s.projects.map((p) => p.id);
  addAgent('agt_codex', 'Codex', 'builder', 'codex', '落代码、重构、跑测试；单项目内交付 diff', pids);
  addAgent('agt_gemini', 'Gemini', 'researcher', 'gemini', '长上下文、资料整理、备选路线', pids);
  addAgent('agt_gemini_agent', 'Gemini Agent', 'reviewer', 'gemini_agent', '只读审查：read_file/list_dir/grep 实读代码，无写/shell 权限', pids);
  addAgent('agt_antigravity', 'Antigravity', 'architect', 'antigravity', 'Opus 4.6 视角的架构/契约/风险审查', pids);
  addAgent('agt_muse', 'Muse', 'external', 'muse', '外部视角、创意、跨域联想', pids);
  addAgent('agt_qwen', 'Qwen', 'researcher', 'qwen', '快速评审、中文资料、低成本并行意见', pids);
  addAgent('agt_glm', 'GLM', 'architect', 'glm', '架构/契约/风险审查、中文推理', pids);
  addAgent('agt_kimi', 'Kimi', 'researcher', 'kimi', '长上下文、跨文件研究、长程任务拆解', pids);
  addAgent('agt_lead', 'DSH lead', 'lead', 'dsh', '当前 DSH 主会话：协调、拆任务、验收、合并结论', pids);

  const map = { agt_architect: 'antigravity', agt_builder: 'codex', agt_reviewer: 'antigravity', agt_ops: 'dsh' };
  for (const a of s.agents) {
    if (!a.providerId && map[a.id]) { a.providerId = map[a.id]; changed = true; }
  }
  const room = s.rooms[0];
  // MARK:ctx-trim-backfill — 结构兜底：缺字段时补默认值。
  if (!room.contextLimit) { room.contextLimit = 4; changed = true; }
  if (!room.contextMsgChars) { room.contextMsgChars = 3000; changed = true; }
  if (!room.recallMsgChars) { room.recallMsgChars = 600; changed = true; }
  if (!room.leadContextLimit) { room.leadContextLimit = 4; changed = true; }
  if (room.recallTopK === undefined) { room.recallTopK = 5; changed = true; }
  if (room.recallMinScore === undefined) { room.recallMinScore = 0.05; changed = true; }
  // MARK:roster-no-force — 这里原来有一段强制迁移：把 agt_gemini / agt_antigravity / agt_muse
  // 从成员里剔掉，再把 agt_qwen / agt_glm / agt_kimi 塞回来。那是早期口径（agy 还是桥接、
  // 三个 api 当成员）。后来口径反了——agy 成了 cli 主力、gemini 额度独立要留着、
  // 三个 api 只当扳手——但这段没删，于是**每次启动都把用户设的成员表覆盖回旧默认**。
  // 现在只兜底"完全没有成员"的情况，其余一律尊重用户设置。
  if (!Array.isArray(room.memberAgentIds) || room.memberAgentIds.length === 0) {
    room.memberAgentIds = ['agt_codex', 'agt_lead', 'agt_antigravity', 'agt_gemini'];
    changed = true;
  }
  if (!room.memberAgentIds.includes('agt_codex')) { room.memberAgentIds.unshift('agt_codex'); changed = true; }
  // MARK:room-host — 幂等补齐已有房间的 hostAgentId（本变体默认 agt_codex）。
  if (typeof room.hostAgentId !== 'string' || !room.hostAgentId) {
    room.hostAgentId = 'agt_codex';
    changed = true;
  }
  if (!Array.isArray(room.autoMemberIds) || room.autoMemberIds.length === 0) { room.autoMemberIds = ['agt_codex']; changed = true; }
  if (!room.autoMemberIds.includes('agt_codex')) { room.autoMemberIds.unshift('agt_codex'); changed = true; }
  if (typeof room.bridgeEnabled !== 'boolean') { room.bridgeEnabled = false; changed = true; }
  // MARK:pruned-2026-12-13 — 工具模型开关迁移补齐，零引用已删
  // MARK:route-shadow — 幂等补齐已有 room 的 autoRouteEnabled（默认 false）。
  if (typeof room.autoRouteEnabled !== 'boolean') { room.autoRouteEnabled = false; changed = true; }
  // MARK:l1-normalize / MARK:project-scoped-recall — 幂等补齐 Phase 1 开关，确保老盘与变体均可独立回滚。
  if (typeof room.l1NormalizeEnabled !== 'boolean') { room.l1NormalizeEnabled = true; changed = true; }
  if (typeof room.projectScopedRecall !== 'boolean') { room.projectScopedRecall = true; changed = true; }
  if (typeof room.includeGlobalHistory !== 'boolean') { room.includeGlobalHistory = false; changed = true; }
  // MARK:l3-shared-base — 幂等补齐 Phase 2 开关（默认 false 保证不改变既有路径）。
  if (typeof room.sharedContextBaseEnabled !== 'boolean') { room.sharedContextBaseEnabled = false; changed = true; }
  if (typeof room.pinnedKbCardEnabled !== 'boolean') { room.pinnedKbCardEnabled = false; changed = true; }
  if (room.orch === undefined) { room.orch = null; changed = true; }
  if (!Array.isArray(room.messages)) { room.messages = []; changed = true; }
  if (!room.protocol) { room.protocol = '圆桌规则：先回应其他人的观点；允许反对和保留意见；改进必须先提案，经用户确认后才生效；每轮结束由主持人收敛。'; changed = true; }
  if (!Number.isFinite(room.summaryEveryMessages)) { room.summaryEveryMessages = 8; changed = true; }
  if (typeof room.lastSummaryAt !== 'string') { room.lastSummaryAt = ''; changed = true; }
  if (!Array.isArray(s.phases)) { s.phases = []; changed = true; }
  if (!Array.isArray(s.handoffs)) { s.handoffs = []; changed = true; }
  if (!Array.isArray(s.proposals)) { s.proposals = []; changed = true; }
  if (!Array.isArray(s.summaries)) { s.summaries = []; changed = true; }
  for (const a of s.agents) { if (typeof a.instructions !== 'string') { a.instructions = ''; changed = true; } }
  // MARK:agent-admin-status — 持久态结构不变量：每个 agent 必须有 adminStatus 且盘上不得残留 status
  // （status 由出口 deriveAgentStatus 现算）；同时自愈人工编辑或旧盘回灌的 status 字段。
  for (const ag of s.agents || []) {
    if (ag.adminStatus === undefined) {
      ag.adminStatus = ['offline', 'disabled', 'archived'].includes(ag.status) ? ag.status : 'active';
      changed = true;
    }
    if (ag.status !== undefined) { delete ag.status; changed = true; }
  }

  const usedLogs = new Set();
  for (const p of s.projects) {
    let path = p.logPath && isAbsolute(p.logPath) ? p.logPath : logPathFor(p);
    if (usedLogs.has(path)) path = join(LOG_ROOT, safeLogName(p.name) + '-' + p.id + '.jsonl');
    usedLogs.add(path);
    if (p.logPath !== path) { p.logPath = path; changed = true; }
  }
  return changed;
}

export const SCHEMA_MIGRATIONS = [
  {
    version: 1,
    name: 'glm-default-model',
    // 修复早期默认模型 glm-4.6（无 GLM_MODEL 覆盖时切到 glm-4.5-air）
    up(s) {
      const glm = (s.providers || []).find((p) => p.id === 'glm');
      if (glm && glm.model === 'glm-4.6' && !process.env.GLM_MODEL) {
        glm.model = 'glm-4.5-air';
        return true;
      }
      return false;
    },
  },
  {
    version: 2,
    name: 'reasoning-token-budget',
    // MARK:reasoning-token-budget — glm / kimi 是推理模型，maxTokens < 2000 时 reasoning 会吃光额度导致空回复；
    // 统一抬到 2400（覆盖并取代原先已被覆盖的 kimi 800→1000 分支）。
    up(s) {
      let changed = false;
      for (const rp of s.providers || []) {
        if ((rp.id === 'glm' || rp.id === 'kimi') && (Number(rp.maxTokens) || 0) < 2000) {
          rp.maxTokens = 2400;
          rp.updatedAt = now();
          changed = true;
        }
      }
      return changed;
    },
  },
  {
    version: 3,
    name: 'room-context-and-recall-defaults',
    // MARK:ctx-trim-p1 / MARK:role-recall-default — 将旧默认 contextLimit=6 收紧为 4，
    // 并一次性把老房间的 semanticRecall(undefined/false) 迁为 true（保留 semanticRecallMigrated 兼容老判断）。
    up(s) {
      const r0 = (s.rooms || [])[0];
      if (!r0) return false;
      let changed = false;
      if (r0.contextLimit === 6) { r0.contextLimit = 4; changed = true; }
      if (!r0.semanticRecallMigrated) {
        if (r0.semanticRecall === undefined || r0.semanticRecall === false) {
          r0.semanticRecall = true;
        }
        r0.semanticRecallMigrated = true;
        changed = true;
      }
      return changed;
    },
  },
  {
    version: 4,
    name: 'antigravity-to-agy-cli',
    // MARK:agy-cli — 将 Antigravity 从早期桌面端应用桥接迁为 CLI（agy.exe），删除废弃 appPath。
    up(s) {
      const ag = (s.providers || []).find((p) => p.id === 'antigravity');
      if (!ag) return false;
      let changed = false;
      const agyPath = join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
      if (ag.kind !== 'cli') { ag.kind = 'cli'; changed = true; }
      if (!ag.command) { ag.command = agyPath; changed = true; }
      if (!ag.cliStyle) { ag.cliStyle = 'agy'; changed = true; }
      if (!ag.model) { ag.model = 'gemini-4-carbon-medium'; changed = true; }
        // MARK:agy-no-default-workdir — 原来这里给 antigravity 硬补 workdir='D:\work-0'。
        // 那让 agy 能看到 D:\work-0 下所有工程，在 0017 项目里引用 dsh-multiagent 的文件；
        // 而 collectWorkDirs 又会把整个 D:\work-0 当审计基准，放行跨工程相对引用。
        // 现在留空，由 effectiveCwd（project.path）决定；无项目视图时 buildSpawnSpec 有 'D:\work-0' 兜底。
        // 用户若要显式指定，在 state.json 里手填 workdir 即可（本迁移不再覆盖）。
      if (ag.toolModel === undefined) { ag.toolModel = ''; changed = true; }
      if (ag.toolModelEnv === undefined) { ag.toolModelEnv = ''; changed = true; }
      if (ag.appPath !== undefined) { delete ag.appPath; changed = true; }
      if (!ag.name || ag.name !== 'Antigravity') { ag.name = 'Antigravity'; ag.updatedAt = now(); changed = true; }
      if (ag.status !== 'ready') { ag.status = 'ready'; changed = true; }
      return changed;
    },
  },
  {
    version: 5,
    name: 'provider-timeouts-raised',
    // MARK:timeout-raised — 抬高长任务 CLI/DSH 超时（agy 15m、codex 10m、gemini_web/dsh 5m），
    // 覆盖并取代原不可达的 !ag.timeoutMs → 300000 分支。
    up(s) {
      let changed = false;
      const TARGETS = { antigravity: 900000, codex: 600000, gemini_web: 300000, dsh: 300000 };
      for (const [id, want] of Object.entries(TARGETS)) {
        const pv = (s.providers || []).find((x) => x.id === id);
        if (pv && (Number(pv.timeoutMs) || 0) < want) {
          pv.timeoutMs = want;
          pv.updatedAt = now();
          changed = true;
        }
      }
      return changed;
    },
  },
  {
    version: 6,
    name: 'gemini-to-web-cdp-and-slim-desc',
    // MARK:gemini-desc-slim / MARK:gemini-api-provider — 精简 agt_gemini 冗长描述（>80 字）并切到 gemini_web CDP 通道。
    up(s) {
      let changed = false;
      const gm = (s.agents || []).find((a) => a.id === 'agt_gemini');
      if (!gm) return false;
      if (!gm.description || gm.description.length > 80) {
        gm.description = GEMINI_SLIM_DESC;
        gm.updatedAt = now();
        changed = true;
      }
      if (gm.providerId !== 'gemini_web' && (s.providers || []).some((p) => p.id === 'gemini_web')) {
        gm.providerId = 'gemini_web';
        gm.description = GEMINI_SLIM_DESC;
        gm.updatedAt = now();
        changed = true;
      }
      return changed;
    },
  },
  {
    version: 7,
    name: 'room-messages-prompt-hash',
    // MARK:prompt-migration — 将非桥接老消息里残留的 prompt 原文转成 promptHash(sha256[:16]) + promptBytes 并删 m.prompt，
    // 保留 status==='pending' 桥接消息的 prompt。
    up(s) {
      const isBridgeMessage = (m) => Boolean(m && m.status === 'pending');
      let migrated = 0;
      let freedBytes = 0;
      for (const r of s.rooms || []) {
        if (!Array.isArray(r?.messages)) continue;
        for (const m of r.messages) {
          if (!m || typeof m.prompt !== 'string' || m.prompt.length === 0) continue;
          if (m.promptHash) continue;
          if (isBridgeMessage(m)) continue;
          const bytes = Buffer.byteLength(m.prompt, 'utf8');
          m.promptHash = createHash('sha256').update(m.prompt).digest('hex').slice(0, 16);
          m.promptBytes = bytes;
          delete m.prompt;
          migrated++;
          freedBytes += bytes;
        }
      }
      if (migrated > 0) {
        console.log(`[dsh-multiagent] prompt 迁移：${migrated} 条 → 释放 ${(freedBytes / 1024).toFixed(1)} KB`);
        return true;
      }
      return false;
    },
  },
  {
    version: 8,
    name: 'agent-status-to-admin-status',
    // MARK:agent-admin-status — 历史持久化 status 迁到 adminStatus 并移除 status（同时由 ensureStructure 持续兜底）。
    up(s) {
      let changed = false;
      for (const ag of s.agents || []) {
        if (ag.adminStatus === undefined) {
          ag.adminStatus = ['offline', 'disabled', 'archived'].includes(ag.status) ? ag.status : 'active';
          changed = true;
        }
        if (ag.status !== undefined) { delete ag.status; changed = true; }
      }
      if (changed) return true;
      return false;
    },
  },
  {
    version: 9,
    name: 'room-context-msg-chars-and-recall-decouple',
    // MARK:ctx-decouple-migration — 老 state.json 已固化 contextMsgChars=600 与 recallTopK=8，
    // 一次性幂等升级到 3000 / 5 并补 recallMsgChars=600；用户手动设过别的值一律保留。
    up(s) {
      let changed = false;
      for (const r of s.rooms || []) {
        if (!r) continue;
        if (r.contextMsgChars === 600) { r.contextMsgChars = 3000; changed = true; }
        if (r.recallMsgChars === undefined) { r.recallMsgChars = 600; changed = true; }
        if (r.recallTopK === 8) { r.recallTopK = 5; changed = true; }
      }
      return changed;
    },
  },
];

export const LATEST_SCHEMA_VERSION = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1].version;

function ensureExtras(s) {
  let changed = ensureStructure(s);
  const currentVer = Number.isInteger(s.schemaVersion) && s.schemaVersion >= 0 ? s.schemaVersion : 0;
  if (currentVer < LATEST_SCHEMA_VERSION) {
    for (const mig of SCHEMA_MIGRATIONS) {
      if (currentVer < mig.version) {
        if (mig.up(s)) changed = true;
      }
    }
    s.schemaVersion = LATEST_SCHEMA_VERSION;
    changed = true;
  }
  return changed;
}

export function defaultState() {
  const t = now();
  const pNew = { id: 'prj_xinqiao', name: '新桥', path: 'D:\\work-0\\新桥', description: 'SUBJECT / ActionBus / capability / eventlog 的干净内核', status: 'active', createdAt: t, updatedAt: t };
  const pLegacy = { id: 'prj_legacy', name: '旧项目（示例）', path: join(homedir(), 'Documents', 'dsh-workspace'), description: '示例：接入一个已有工程做只读协同', status: 'active', createdAt: t, updatedAt: t };
  const roles = [
    { id: 'agt_architect', name: '架构师', role: 'architect', description: '定契约、拆边界、审查跨工程影响', model: 'inherit', maxParallel: 1, projectIds: [pNew.id, pLegacy.id], adminStatus: 'active', createdAt: t, updatedAt: t },
    { id: 'agt_builder', name: '实现者', role: 'builder', description: '在单个项目内实现、测试、交付 diff', model: 'inherit', maxParallel: 2, projectIds: [pNew.id], adminStatus: 'active', createdAt: t, updatedAt: t },
    { id: 'agt_reviewer', name: '审查者', role: 'reviewer', description: '只读审查、复现、找反例，不改生产文件', model: 'inherit', maxParallel: 1, projectIds: [pNew.id, pLegacy.id], adminStatus: 'active', createdAt: t, updatedAt: t },
    { id: 'agt_ops', name: '运维', role: 'ops', description: '巡检、部署预检、回滚验证；不碰人格/记忆', model: 'inherit', maxParallel: 1, projectIds: [pLegacy.id], adminStatus: 'active', createdAt: t, updatedAt: t },
  ];
  return { version: 1, projects: [pNew, pLegacy], agents: roles, tasks: [], runs: [], createdAt: t, updatedAt: t };
}

// MARK:pure-helpers-hoist — 不依赖 createStore 闭包的纯函数提到模块级（ensure 依赖 base、event 依赖 logPath、snapshot 依赖 load，保留在闭包内）。
function isValidStateShape(obj) {
  return Boolean(obj && typeof obj === 'object' && Array.isArray(obj.projects) && Array.isArray(obj.agents));
}

// MARK:prompt-digest — P1-5 非桥接消息（status !== 'pending'）不持久化 50KB prompt 原文，
// 只存 promptHash（sha256 前 16 位）与 promptBytes，大幅缩小 state.json 体积与写盘开销。
function packPrompt(rawPrompt, status) {
  const str = String(rawPrompt == null ? '' : rawPrompt);
  const bytes = str ? Buffer.byteLength(str, 'utf8') : 0;
  const hash = str ? createHash('sha256').update(str).digest('hex').slice(0, 16) : '';
  const isBridge = status === 'pending';
  return {
    prompt: isBridge ? asText(str, 50000) : '',
    promptHash: hash,
    promptBytes: bytes,
  };
}

// MARK:stage-summary — 只保存摘要需要的可选字段，refs 中的对象仅取路径。
function summaryFields(input) {
  const fields = {};
  if (typeof input.summary === 'string') fields.summary = asText(input.summary, 40);
  if (input.refs !== undefined) {
    const refs = Array.isArray(input.refs) ? input.refs : [input.refs];
    fields.refs = refs.map(r => asText(typeof r === 'string' ? r : r?.path, 1024).trim()).filter(Boolean).slice(0, 6);
  }
  return fields;
}

function buildRoomMessageRecord(input = {}) {
  const status = input.status || 'done';
  const packed = packPrompt(input.prompt, status);
  return {
    id: short('msg'),
    ...summaryFields(input), // MARK:stage-summary
    kind: input.kind === 'user' ? 'user' : input.kind === 'system' ? 'system' : 'agent',
    agentId: input.agentId || null,
    projectId: asText(input.projectId, 80),
    phaseId: asText(input.phaseId, 80),
    round: Number(input.round) || 0,
    proposals: Array.isArray(input.proposals) ? input.proposals : [],
    mentions: Array.isArray(input.mentions) ? input.mentions.map((x) => asText(x, 40)).filter(Boolean) : [],
    text: asText(input.text, 50000),
    status,
    prompt: packed.prompt,
    ...(packed.promptHash ? { promptHash: packed.promptHash, promptBytes: packed.promptBytes } : {}),
    // MARK:host-audit — P0-1 宿主审计结果字段（flags / details / checkedAt）。
    ...(input.audit ? { audit: input.audit } : {}),
    createdAt: now(), updatedAt: now(),
  };
}

// MARK:room-archive — 可选把 archive/ 下超过 30 天的 .jsonl 用 gzipSync 压缩成 .jsonl.gz 并删原文件。
async function compressOldArchives(archiveDir, maxAgeDays = 30) {
  const compressed = [];
  const cutoff = Date.now() - maxAgeDays * 86400_000;
  const entries = await readdir(archiveDir).catch(() => []);
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const fullPath = join(archiveDir, name);
    try {
      const st = await stat(fullPath);
      if (!st.isFile() || st.mtimeMs >= cutoff) continue;
      const raw = await readFile(fullPath);
      const gzPath = fullPath + '.gz';
      await writeFile(gzPath, gzipSync(raw));
      await unlink(fullPath);
      compressed.push(name + '.gz');
    } catch {}
  }
  return compressed;
}

export function createStore(root) {
  const base = root || process.env.DSH_MULTIAGENT_HOME || join(homedir(), '.dsh', 'multiagent');
  const statePath = join(base, 'state.json');
  const logPath = join(base, 'events.jsonl');
  // MARK:route-shadow — Shadow 路由日志独立落盘（与 events.jsonl 同目录但不混写）。
  const routeShadowPath = join(base, 'route-shadow.jsonl');
  let cache = null;

  // ============ 分区 1/4 持久化：load / save / mutate / recover ============

  async function ensure() { await mkdir(base, { recursive: true }); }
  // MARK:load-single-flight — 冷启动瞬间可能被 roomSnapshot() 与首个 HTTP 请求
  // 并发调用，各自 readFile 甚至并发触发 save()。这里用单例 Promise 去重。
  let loadPromise = null;
  async function load() {
    // MARK:cache-hit-extras — 原来 `if (cache) return cache` 直接返回，ensureExtras 只在
    // 首次 load 时跑；一旦 cache 被别的路径先填上（比如启动早期的 snapshot），所有幂等迁移
    // 都被跳过，字段永远补不上。现在 cache 命中时也补跑一次 extras（有 extrasApplied 标记，
    // 只跑一次，不影响性能）。
    if (cache) {
      if (!cache.__extrasApplied) {
        if (ensureExtras(cache)) await save(cache);
        cache.__extrasApplied = true;
      }
      return cache;
    }
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
    await ensure();
    // MARK:load-safe — 原来 catch 里直接 cache = defaultState() 再 save()：
    // readFile 在并发 rename 的瞬间可能因锁冲突失败（Windows 常见），
    // 那样一次瞬时失败就会把用户全部历史清空并写盘。现在：
    //   ① 读不动的文件另存 .broken-<时间戳>（留证据、不覆盖）
    //   ② 从最近的 .bak-* / .broken-* 里找一个能解析的恢复
    //   ③ 全都读不出来才退回 defaultState
    try {
      const parsed = JSON.parse(await readFile(statePath, 'utf8'));
      // MARK:load-main-shape — 主 state.json 也要校验结构：若损坏成 `{}` / `null` / `[]`，
      // JSON.parse 不会抛错，但随后 ensureExtras 里 s.projects.map 会 TypeError 炸掉 load()。
      if (!isValidStateShape(parsed)) throw new Error('invalid state shape');
      cache = parsed;
    } catch (err) {
      let recovered = null;
      let recoveredFrom = '';
      try {
        const exists = await access(statePath).then(() => true, () => false);
        if (exists) await copyFile(statePath, statePath + '.broken-' + Date.now()).catch(() => {});
        // MARK:load-recover-order — 按 mtime 倒序而不是字典序：
        // 字典序里 'broken' 排在 'bak' 后面，reverse 后旧 .broken-* 会压过更新的 .bak-*。
        const files = await readdir(base).catch(() => []);
        const names = files.filter((f) => /^state\.json(\.bak-|\.broken-)/.test(f));
        const withTime = [];
        for (const f of names) {
          try { withTime.push({ f, t: (await stat(join(base, f))).mtimeMs }); } catch {}
        }
        withTime.sort((a, b) => b.t - a.t);
        for (const { f } of withTime) {
          try {
            const parsed = JSON.parse(await readFile(join(base, f), 'utf8'));
            // MARK:load-recover-shape — 只过 JSON.parse 不够：{} / [] / null 都能过，
            // 随后 ensureExtras 里 s.projects.map 会 TypeError 把 load() 炸掉。
            if (isValidStateShape(parsed)) {
              recovered = parsed;
              recoveredFrom = f;
              break;
            }
          } catch {}
        }
      } catch {}
      if (recovered) {
        cache = recovered;
        await event('state.recovered', { from: recoveredFrom || 'backup', reason: String(err && err.message || err) }).catch(() => {});
      } else {
        cache = defaultState();
        await event('state.reset', { reason: String(err && err.message || err) }).catch(() => {});
      }
      await save(cache);
    }
    if (ensureExtras(cache)) await save(cache);
    cache.__extrasApplied = true;
    await ensureProjectLogs(cache);
    return cache;
    })();
    try { return await loadPromise; } finally { loadPromise = null; }
  }
  async function save(data = cache) {
    await ensure();
    // MARK:save-unique-tmp — 原来固定用 state.json.tmp，并发写会互相覆盖同一文件，
    // 再 rename 到同一目标在 Windows 上容易 EPERM/ENOENT。改成每次唯一临时名，
    // 失败时清掉自己的临时文件；真正的串行由 mutate 队列保证。
    // MARK:save-win-retry — Windows 上杀软/索引器/短时读取句柄会让 rename 偶发 EPERM/EACCES/EBUSY，
    // 增加 3 次短退避重试减少瞬时写盘失败。
    const tmp = statePath + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await rename(tmp, statePath);
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          const code = e && e.code;
          if (attempt < 2 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
            await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
            continue;
          }
          throw e;
        }
      }
      if (lastErr) throw lastErr;
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }

  async function ensureProjectLogs(s) {
    // MARK:hash-dir-mkdir — 不再只建 LOG_ROOT：每个工程的 path 可能在 <hash12>/ 子目录里，
    // 所以下面循环里改成 mkdir(dirname(path))。空 LOG_ROOT 时循环会自然建出来。
    for (const p of s.projects) {
      const path = logPathFor(p);
      try { await mkdir(dirname(path), { recursive: true }); } catch {}
      try { await access(path); }
      catch {
        try { await appendFile(path, JSON.stringify({ ts: now(), projectId: p.id, project: p.name, kind: 'project.log.header', summary: '独立工程日志建立；本项目只写这一份。' }) + '\n', { flag: 'a' }); }
        catch {}
      }
    }
  }

  async function appendProjectLog(projectId, kind, payload) {
    const s = await load();
    const p = find(s.projects, projectId);
    if (!p) return;
    try {
      // MARK:hash-dir-mkdir — 见 ensureProjectLogs：建到 dirname，兼容 <hash12>/ 子目录。
      const path = logPathFor(p);
      try { await mkdir(dirname(path), { recursive: true }); } catch {}
      try { await access(path); }
      catch {
        await appendFile(path, JSON.stringify({ ts: now(), projectId: p.id, project: p.name, kind: 'project.log.header', summary: '独立工程日志建立；本项目只写这一份。' }) + '\n', 'utf8');
      }
      await appendFile(path, JSON.stringify({ ts: now(), projectId: p.id, project: p.name, kind, ...(payload || {}) }) + '\n', 'utf8');
    } catch {}
  }

  async function event(kind, payload) {
    try { await appendFile(logPath, JSON.stringify({ ts: now(), kind, ...payload }) + '\n', 'utf8'); } catch {}
  }
  // MARK:mutate-serial — 所有写操作排成一条链，消除并发 rename 抢同一个 state.json。
  // 原来多 agent 并行回写时各自 save()，Windows 下 rename 目标被占用就 EPERM，
  // 或者后写完的覆盖先写完的（丢更新）。失败不能让链断掉，所以 next 吞掉错误。
  // MARK:mutate-transactional — 先在 structuredClone 副本上改、落盘成功后再提交 cache。
  // 原来直接改内存 cache，一旦 fn 半途抛错（如 updateTask 改完 title 后校验 status 失败）
  // 或 save() 写盘失败，脏数据已留在 cache 里并在下次无关写入时静默落盘。
  let writeChain = Promise.resolve();
  function mutate(fn, kind, payload) {
    const run = writeChain.then(async () => {
      const s = await load();
      const draft = structuredClone(s);
      const out = await fn(draft);
      draft.updatedAt = now();
      await save(draft);
      cache = draft;
      await event(kind, payload || {});
      return out === undefined ? out : structuredClone(out);
    });
    writeChain = run.then(() => {}, () => {});
    return run;
  }
  const cleanPath = (p) => {
    const v = String(p || '').trim();
    if (!v) return '';
    if (!isAbsolute(v)) return '';
    return resolve(v);
  };
  const find = (arr, id) => arr.find((x) => x.id === id);

  // MARK:reconcile-on-startup — 启动时收拾残留运行态，**单次原子 mutate**。
  // 原来在 index.js 里逐条 updateRoomMessage：每条都全量写盘 + rename，几十条就排一队；
  // 而且只扫了 roomSnapshot 的最后 60 条；更糟的是把 status: 'pending' 也标成了 failed
  // ——pending 是桥接消息（Gemini/Muse/未配 key）等用户手工回填的状态，标成 failed 之后
  // /api/room/reply 就匹配不到了。这里只收口 running，pending 一律不动。
  async function reconcileOnStartup() {
    // MARK:reconcile-noop-skip — 干净启动时跳过空写盘和冗余 state.reconcile 事件。
    const cur = await load().catch(() => null);
    const curRoom = cur?.rooms?.[0];
    if (!curRoom) return { fixed: 0, orch: false };
    const needOrch = Boolean(curRoom.orch && (curRoom.orch.status === 'running' || curRoom.orch.status === 'stopping'));
    const needMsg = (curRoom.messages || []).some((m) => m.status === 'running');
    const needRuns = (cur?.runs || []).some((r) => r && r.status === 'running');
    if (!needOrch && !needMsg && !needRuns) return { fixed: 0, orch: false };
    return mutate((s) => {
      const room = s.rooms[0];
      if (!room) return { fixed: 0, orch: false };
      const t = now();
      let orchFixed = false;
      // orch 卡在 running / stopping 的也一并收口
      if (room.orch && (room.orch.status === 'running' || room.orch.status === 'stopping')) {
        room.orch.status = 'interrupted';
        room.orch.endedAt = t;
        room.orch.error = 'DSH 进程重启，run 已中断';
        orchFixed = true;
      }
      let fixed = 0;
      for (const m of room.messages || []) {
        // 只碰 running；pending 是等人工回填的桥接消息，绝不能动
        if (m.status !== 'running') continue;
        m.status = 'failed';
        m.text = (m.text || '') + '\n\n[进程重启，这一轮已中断]';
        m.updatedAt = t;
        fixed++;
      }
      // MARK:task-executor — 重启收口：遗留在 running 的单点任务 run 标记为 failed，避免永久悬挂。
      for (const r of s.runs || []) {
        if (!r || r.status !== 'running') continue;
        r.status = 'failed';
        r.result = (r.result ? r.result + '\n' : '') + 'DSH 进程重启，单点任务执行已中断';
        r.updatedAt = t;
        const task = find(s.tasks || [], r.taskId);
        if (task && task.status === 'running') {
          task.status = 'blocked';
          task.updatedAt = t;
        }
      }
      return { fixed, orch: orchFixed };
    }, 'state.reconcile', {}).catch(() => ({ fixed: 0, orch: false }));
  }

  // ============ 分区 2/4 看板 CRUD：project / agent / task / run / proposal ============

  async function upsertProject(input = {}) {
    const result = await mutate((s) => {
      const name = asText(input.name, 80).trim();
      if (!name) throw new Error('project name is required');
      const path = cleanPath(input.path);
      if (!path) throw new Error('project path must be absolute');
      let p = input.id ? find(s.projects, input.id) : s.projects.find((x) => x.name === name);
      if (p) {
        if (!p.logPath) p.logPath = logPathFor(p);
        p.name = name; p.path = path;
        // MARK:upsert-partial-preserve — 更新已有记录时，调用方未传的字段不覆盖清空，避免局部更新丢数据。
        if (input.description !== undefined) p.description = asText(input.description, 2000);
        if (input.status !== undefined) p.status = input.status === 'archived' ? 'archived' : 'active';
        p.updatedAt = now();
      } else {
        p = { id: short('prj'), name, path, description: asText(input.description, 2000), status: 'active', createdAt: now(), updatedAt: now() };
        p.logPath = logPathFor(p);
        s.projects.push(p);
      }
      return p;
    }, 'project.upsert', { name: input.name });
    await appendProjectLog(result.id, 'project.upsert', { summary: result.name, path: result.path });
    return result;
  }


  async function upsertPhase(input = {}) {
    const result = await mutate((s) => {
      const projectId = asText(input.projectId, 80);
      const project = find(s.projects, projectId);
      if (!project) throw new Error('phase project not found');
      const name = asText(input.name, 120).trim();
      if (!name) throw new Error('phase name is required');
      const status = ['planned', 'active', 'review', 'done'].includes(input.status) ? input.status : 'planned';
      let phase = input.id ? find(s.phases, input.id) : s.phases.find((x) => x.projectId === projectId && x.name === name);
      if (phase) {
        phase.name = name;
        if (input.goal !== undefined) phase.goal = asText(input.goal, 4000);
        if (input.status !== undefined) phase.status = status;
        if (input.progress !== undefined) phase.progress = Math.max(0, Math.min(100, Number(input.progress) || 0));
        phase.updatedAt = now();
      } else {
        phase = { id: short('phs'), projectId, name, goal: asText(input.goal, 4000), status, progress: Math.max(0, Math.min(100, Number(input.progress) || 0)), createdAt: now(), updatedAt: now() };
        s.phases.push(phase);
      }
      return phase;
    }, 'phase.upsert', { projectId: input.projectId, name: input.name });
    await appendProjectLog(result.projectId, 'phase.upsert', { phaseId: result.id, name: result.name, status: result.status });
    return result;
  }

  // MARK:write-coalesce-turn — 构造单条提案记录的公共校验/封装，供 createProposal / completeRoomMessage / replyRoomMessage 复用。
  function buildProposalRecord(s, input = {}) {
    const project = find(s.projects, input.projectId) || s.projects[0];
    if (!project) throw new Error('proposal project not found');
    const title = asText(input.title, 200).trim();
    if (!title) throw new Error('proposal title is required');
    const kind = ['change', 'self_upgrade', 'agent_upgrade', 'room_upgrade'].includes(input.kind) ? input.kind : 'change';
    return {
      id: short('prp'), projectId: project.id, phaseId: asText(input.phaseId, 80) || '',
      title, why: asText(input.why, 5000), impact: asText(input.impact, 5000), rollback: asText(input.rollback, 5000),
      kind, targetType: input.targetType === 'agent' || input.targetType === 'room' ? input.targetType : 'none',
      targetAgentId: asText(input.targetAgentId, 80) || '', instruction: asText(input.instruction, 8000),
      status: 'pending', createdBy: asText(input.createdBy, 80) || 'room', createdAt: now(), updatedAt: now(),
    };
  }

  async function createProposal(input = {}) {
    const result = await mutate((s) => {
      const proposal = buildProposalRecord(s, input);
      s.proposals.push(proposal);
      return proposal;
    }, 'proposal.create', { projectId: input.projectId, title: input.title });
    await appendProjectLog(result.projectId, 'proposal.create', { proposalId: result.id, title: result.title, kind: result.kind });
    return result;
  }

  async function decideProposal(input = {}) {
    const result = await mutate((s) => {
      const p = find(s.proposals, input.id);
      if (!p) throw new Error('proposal not found');
      if (p.status !== 'pending') throw new Error('proposal already decided');
      if (!['approved', 'rejected'].includes(input.decision)) throw new Error('decision must be approved or rejected');
      p.status = input.decision; p.decisionNote = asText(input.note, 5000); p.decidedBy = asText(input.by, 80) || 'user'; p.decidedAt = now(); p.updatedAt = now();
      // MARK:proposal-nonempty-instruction — 只有 instruction 非空才追加到角色指令/会议规则，避免写入空壳时间戳。
      if (p.status === 'approved' && (p.kind === 'self_upgrade' || p.kind === 'agent_upgrade' || p.kind === 'room_upgrade') && String(p.instruction || '').trim()) {
        if (p.targetType === 'agent' && p.targetAgentId) {
          const a = find(s.agents, p.targetAgentId);
          if (a) { a.instructions = [a.instructions || '', '【用户批准 ' + now() + '】' + p.instruction].filter(Boolean).join('\n'); a.updatedAt = now(); }
        } else {
          const room = s.rooms[0];
          room.protocol = [room.protocol || '', '【用户批准 ' + now() + '】' + p.instruction].filter(Boolean).join('\n');
          room.updatedAt = now();
        }
      }
      return p;
    }, 'proposal.decide', { id: input.id, decision: input.decision });
    await appendProjectLog(result.projectId, 'proposal.decide', { proposalId: result.id, decision: result.status, title: result.title });
    return result;
  }

  async function upsertAgent(input = {}) {
    return mutate((s) => {
      // MARK:upsert-partial-name — 局部更新（只改 adminStatus / projectIds / model）不该强制重传 name。
      // 之前无条件要求 name，与本函数下方 upsert-partial-preserve 的语义矛盾；
      // 表现为「只改启用状态」的调用被 400 拒绝。改为：更新时沿用已有 name，仅新建时必填。
      const existingAgent = input.id ? find(s.agents, input.id) : null;
      const name = asText(input.name, 80).trim() || (existingAgent ? existingAgent.name : '');
      if (!name) throw new Error('agent name is required');
      const projectIds = Array.isArray(input.projectIds) ? input.projectIds.filter((id) => find(s.projects, id)) : [];
      const maxParallel = Math.max(1, Math.min(4, Number(input.maxParallel) || 1));
      let a = existingAgent || s.agents.find((x) => x.name === name);
      if (a) {
        a.name = name; a.role = asText(input.role, 40) || a.role;
        // MARK:upsert-partial-preserve — 局部更新 agent（如只改 model/role）不清空未传字段。
        if (input.description !== undefined) a.description = asText(input.description, 2000);
        if (input.model !== undefined) a.model = asText(input.model, 80) || 'inherit';
        // MARK:agent-provider — 原来这里完全不处理 providerId，导致任何经 API 创建的
        // agent 都没有 provider、永远路由不到模型（任务派发下拉里选不了）。只有校验到
        // 有效 provider 时才覆盖，避免把已有绑定冲掉。
        if (input.providerId !== undefined) {
          const pid = asText(input.providerId, 40);
          if (pid && find(s.providers, pid)) a.providerId = pid;
        }
        if (input.instructions !== undefined) a.instructions = asText(input.instructions, 8000);
        if (input.maxParallel !== undefined) a.maxParallel = maxParallel;
        if (input.projectIds !== undefined) a.projectIds = projectIds;
        if (input.adminStatus !== undefined && ADMIN_STATUSES.includes(input.adminStatus)) {
          a.adminStatus = input.adminStatus;
        }
        a.updatedAt = now();
      } else {
        // MARK:agent-provider — 新建时也必须落 providerId，否则新 agent 就是空绑定。
        const wantProv = asText(input.providerId, 40);
        const provId = wantProv && find(s.providers, wantProv) ? wantProv : (s.providers[0] ? s.providers[0].id : '');
        const adminStatus = ADMIN_STATUSES.includes(input.adminStatus) ? input.adminStatus : 'active';
        a = { id: short('agt'), name, role: asText(input.role, 40) || 'builder', providerId: provId, description: asText(input.description, 2000), instructions: asText(input.instructions, 8000), model: asText(input.model, 80) || 'inherit', maxParallel, projectIds, adminStatus, createdAt: now(), updatedAt: now() };
        s.agents.push(a);
      }
      return { ...a, status: deriveAgentStatus(s, a) };
    }, 'agent.upsert', { name: input.name });
  }

  async function createTask(input = {}) {
    const result = await mutate((s) => {
      const p = find(s.projects, input.projectId);
      if (!p) throw new Error('project not found');
      const title = asText(input.title, 200).trim();
      if (!title) throw new Error('task title is required');
      const t = {
        id: short('tsk'), projectId: p.id, title,
        brief: asText(input.brief, 20000),
        acceptance: asText(input.acceptance, 8000),
        priority: ['P0', 'P1', 'P2', 'P3'].includes(input.priority) ? input.priority : 'P1',
        status: 'backlog', agentId: input.agentId && find(s.agents, input.agentId) ? input.agentId : null,
        dependsOn: Array.isArray(input.dependsOn) ? input.dependsOn.filter((id) => find(s.tasks, id)) : [],
        runIds: [], createdAt: now(), updatedAt: now(),
      };
      s.tasks.push(t);
      return t;
    }, 'task.create', { title: input.title });
    await appendProjectLog(result.projectId, 'task.create', { summary: result.title, taskId: result.id });
    return result;
  }

  async function updateTask(input = {}) {
    const result = await mutate((s) => {
      const t = find(s.tasks, input.id);
      if (!t) throw new Error('task not found');
      if (input.title !== undefined) {
        const nextTitle = asText(input.title, 200).trim();
        if (!nextTitle) throw new Error('task title is required');
        t.title = nextTitle;
      }
      if (input.brief !== undefined) t.brief = asText(input.brief, 20000);
      if (input.acceptance !== undefined) t.acceptance = asText(input.acceptance, 8000);
      if (input.priority !== undefined) t.priority = ['P0', 'P1', 'P2', 'P3'].includes(input.priority) ? input.priority : t.priority;
      if (input.status !== undefined) {
        if (!TASK_STATUS.includes(input.status)) throw new Error('invalid task status');
        t.status = input.status;
      }
      if (input.agentId !== undefined) t.agentId = input.agentId && find(s.agents, input.agentId) ? input.agentId : null;
      t.updatedAt = now();
      return t;
    }, 'task.update', { id: input.id });
    await appendProjectLog(result.projectId, 'task.update', { summary: result.title, status: result.status });
    return result;
  }

  // MARK:sync-variants — 跨仓改动统一由主仓 scripts/sync-variants.mjs 同步，变体保留 CRLF 与各自 hostAgentId/memberAgentIds/autoMemberIds。
  async function dispatchTask(input = {}) {
    const result = await mutate(async (s) => {
      const t = find(s.tasks, input.taskId);
      if (!t) throw new Error('task not found');
      const a = find(s.agents, input.agentId || t.agentId);
      if (!a) throw new Error('agent not found');
      // MARK:agent-admin-guard — 停用的成员不接活。adminStatus 是人工态（active/offline/disabled/archived），
      // 之前只影响界面的展示（置灰、删除线），后端照样派活 —— 表现为「点了停用但成员还在跑」。
      // 这里显式拒绝，让停用真正生效；要恢复在成员卡上点一下即可。
      const admin = a.adminStatus || 'active';
      if (admin !== 'active') throw new Error('agent is ' + admin + '，不接受派活；先在成员卡上恢复或换一个成员');
      const p = find(s.projects, t.projectId);
      if (!p) throw new Error('project not found');
      if (!a.projectIds.includes(p.id)) throw new Error('agent is not assigned to this project');
      // MARK:project-context-inject — 单点攻坚按项目根读取上下文文件（硬截断 2 KB），缺失/读失败静默跳过。
      const projectContext = await readProjectContext(p.path);
      const prompt = buildPrompt({ task: t, agent: a, project: p, projectContext });
      const run = { id: short('run'), taskId: t.id, agentId: a.id, projectId: p.id, status: 'queued', prompt, result: '', createdAt: now(), updatedAt: now() };
      s.runs.push(run);
      t.runIds.push(run.id); t.agentId = a.id; t.status = 'running'; t.updatedAt = now();
      // MARK:agent-admin-status — agent.status 由出口处按 runs 派生，这里不写盘。
      return { task: t, agent: { ...a, status: deriveAgentStatus(s, a) }, project: p, run, prompt };
    }, 'task.dispatch', { taskId: input.taskId, agentId: input.agentId });
    await appendProjectLog(result.project.id, 'task.dispatch', { taskId: result.task.id, title: result.task.title, agent: result.agent.name, runId: result.run.id });
    return result;
  }

  // MARK:task-executor — 单点攻坚执行器开始执行时，原子将 queued run 推进为 running；
  // 若排队期间已被取消或收口，则不动并返回 started:false。
  async function startRun(input = {}) {
    return mutate((s) => {
      const r = find(s.runs, input.id);
      if (!r) throw new Error('run not found');
      if (r.status !== 'queued') return { run: r, started: false };
      r.status = 'running';
      r.updatedAt = now();
      const t = find(s.tasks, r.taskId);
      if (t && t.status !== 'done') {
        t.status = 'running';
        t.updatedAt = now();
      }
      return { run: r, started: true };
    }, 'run.start', { id: input.id });
  }

  async function finishRun(input = {}) {
    const result = await mutate((s) => {
      const r = find(s.runs, input.id);
      if (!r) throw new Error('run not found');
      if (!RUN_STATUS.includes(input.status)) throw new Error('invalid run status');
      r.status = input.status; r.result = asText(input.result, 50000); r.updatedAt = now();
      const t = find(s.tasks, r.taskId);
      if (t) {
        if (input.status === 'done') t.status = 'review';
        // MARK:run-status-loop-broken — 死循环熔断同样需要人工介入，任务状态与 failed 一致置为 blocked。
        if (input.status === 'failed' || input.status === 'loop_broken') t.status = 'blocked';
        if (input.status === 'cancelled') t.status = 'ready';
        t.updatedAt = now();
      }
      return r;
    }, 'run.finish', { id: input.id, status: input.status });
    await appendProjectLog(result.projectId, 'run.finish', { runId: result.id, status: result.status, result: String(result.result || '').slice(0, 2000) });
    return result;
  }


  async function createHandoff(input) {
    const result = await mutate((s) => {
      const from = find(s.agents, input.from) || s.agents.find((a) => a.name === input.from);
      const to = find(s.agents, input.to) || s.agents.find((a) => a.name === input.to);
      if (!from || !to) throw new Error('handoff from/to agent not found');
      if (!asText(input.goal).trim()) throw new Error('handoff goal is required');
      if (!asText(input.completion).trim()) throw new Error('handoff completion is required');
      const project = input.projectId ? find(s.projects, input.projectId) : null;
      const writePolicy = input.writePolicy && typeof input.writePolicy === 'object' ? input.writePolicy : { mode: 'read_only', paths: [] };
      const h = {
        id: short('hof'),
        from: from.id,
        to: to.id,
        projectId: project?.id || '',
        phaseId: asText(input.phaseId, 80),
        round: Number(input.round) || 0,
        goal: asText(input.goal, 2000),
        completion: asText(input.completion, 2000),
        references: Array.isArray(input.references) ? input.references.map((x) => asText(x, 500)).slice(0, 20) : [],
        writePolicy: { mode: asText(writePolicy.mode || 'read_only', 40), paths: Array.isArray(writePolicy.paths) ? writePolicy.paths.map((x) => asText(x, 500)).slice(0, 20) : [] },
        status: 'offered',
        evidence: [],
        result: '',
        deadline: asText(input.deadline, 80),
        createdAt: now(), updatedAt: now(),
      };
      s.handoffs.push(h);
      if (s.handoffs.length > 300) s.handoffs = s.handoffs.slice(-300);
      return h;
    }, 'handoff.create', { from: input.from, to: input.to });
    if (result.projectId) await appendProjectLog(result.projectId, 'handoff.create', { handoffId: result.id, from: result.from, to: result.to, goal: result.goal, completion: result.completion, writePolicy: result.writePolicy });
    return result;
  }

  async function updateHandoff(input) {
    const result = await mutate((s) => {
      const h = find(s.handoffs, input.id);
      if (!h) throw new Error('handoff not found');
      if (input.status !== undefined) {
        if (!HANDOFF_STATUS.includes(input.status)) throw new Error('invalid handoff status');
        h.status = input.status;
      }
      if (input.result !== undefined) h.result = asText(input.result, 50000);
      if (input.evidence !== undefined) h.evidence = Array.isArray(input.evidence) ? input.evidence.map((x) => asText(x, 500)).slice(0, 30) : [];
      h.updatedAt = now();
      return h;
    }, 'handoff.update', { id: input.id, status: input.status });
    if (result.projectId) await appendProjectLog(result.projectId, 'handoff.update', { handoffId: result.id, status: result.status, evidence: result.evidence.length });
    return result;
  }

  // ============ 分区 3/4 会议室：message / recall / summary / archive ============

  async function setRoomRun(input = {}) {
    const result = await mutate((s) => {
      const room = s.rooms[0];
      if (input.clear) { room.orch = null; room.updatedAt = now(); return null; }
      // MARK:stop-no-pollute — 条件写：只有当前 run 就是 input.id 且状态等于 onlyIfStatus 时才改，
      // 防止 /stop 与 run 收口赛跑时把已结束的 run 回写成 stopping、或改到别人的 run。
      if (input.onlyIfStatus !== undefined) {
        if (!room.orch || room.orch.id !== input.id || room.orch.status !== input.onlyIfStatus) return room.orch || null;
      }
      const prev = room.orch || {};
      // MARK:room-run-new-reset — 新的 runId 必须重置 startedAt / endedAt / error，
      // 原来无条件继承 prev，导致第 2 轮讨论刚启动就带着第 1 轮的 endedAt 和旧 error。
      const isNewRun = Boolean(input.id && input.id !== prev.id);
      const base = isNewRun ? {} : prev;
      room.orch = {
        id: input.id || base.id || short('orch'),
        status: input.status || base.status || 'running',
        round: input.round === undefined ? (base.round || 1) : Number(input.round),
        maxRounds: input.maxRounds === undefined ? (base.maxRounds || 1) : Number(input.maxRounds),
        agentIds: Array.isArray(input.agentIds) ? input.agentIds : (base.agentIds || []),
        projectId: input.projectId === undefined ? (base.projectId || '') : input.projectId,
        phaseId: input.phaseId === undefined ? (base.phaseId || '') : input.phaseId,
        error: input.error === undefined ? (base.error || '') : asText(input.error, 1000),
        startedAt: base.startedAt || now(),
        endedAt: input.endedAt !== undefined ? input.endedAt : (base.endedAt || ''),
        updatedAt: now(),
      };
      room.updatedAt = now();
      return room.orch;
    }, 'room.run', { status: input.status, round: input.round });
    return result;
  }

  async function summarizeRoom(input = {}) {
    const result = await mutate((s) => {
      const room = s.rooms[0];
      const projectId = asText(input.projectId, 80);
      const phaseId = asText(input.phaseId, 80);
      // MARK:stage-summary — 按项目和阶段提取原始消息，避免递归总结。
      const inProject = x => !projectId || x.projectId === projectId;
      const recent = room.messages.filter(m => inProject(m) && (!phaseId || !m.phaseId || m.phaseId === phaseId)
        && !m.summaryId && m.kind !== 'summary' && m.kind !== 'system');
      const clip = (v, n) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
      const sentences = v => String(v || '').split(/[。！？!?；;\r\n]+|\.(?=\s|$)/).map(x => x.trim()).filter(Boolean);
      const users = recent.filter(m => m.kind === 'user' && m.text).slice(-3);
      const replies = recent.filter(m => m.kind === 'agent' && m.text);
      const decisions = replies.slice(-20).flatMap(m => sentences(m.text))
        .filter(x => /结论|决定|已改|已修|完成|采用/.test(x)).slice(-5);
      // MARK:summary-path-filter — 文本与 refs 共用过滤，避免正则示例挤占文件名额。
      const files = new Set();
      for (const m of recent.slice().reverse()) {
        const refs = Array.isArray(m.refs) ? m.refs : [m.refs];
        const paths = String(m.text || '').match(/D:\\[^\s<>:"，。；、！？”’）】\x60']+/gi) || [];
        for (const ref of [...refs, ...paths]) {
          const path = typeof ref === 'string' ? ref : ref?.path;
          const candidate = typeof path === 'string' ? path.trim() : '';
          if (candidate.length < 6 || candidate.length > 240) continue;
          // 仅排除独立转义符，保留 work、demo、store 等正常路径段。
          if (/[\[\](){}*+?|^$]|\\\\|\.{3}|\\[wds]\b/.test(candidate)) continue;
          files.add(candidate);
          if (files.size === 6) break;
        }
        if (files.size === 6) break;
      }
      const failures = recent.filter(m => ['failed', 'loop_broken'].includes(m.status))
        // MARK:summary-error-line — 优先显式摘要，再找首条错误，跳过模型头。
        .map(m => {
          const summary = clip(m.summary, 80);
          if (summary) return summary;
          const text = String(m.text || '');
          const error = text.match(/(?:error|失败|超时|timeout|抛错|异常)[^\r\n]{0,120}/i);
          if (error) return clip(error[0], 80);
          return clip(text, m.status === 'loop_broken' ? 40 : 60);
        }).filter(Boolean).slice(-3);
      const titles = (items, status, label) => items.filter(x => inProject(x) && x.status === status && x.title)
        .slice(-3).map(x => label + x.title);
      const orch = room.orch && inProject(room.orch) && (!phaseId || !room.orch.phaseId || room.orch.phaseId === phaseId)
        ? room.orch : null;
      const currentId = phaseId || orch?.phaseId;
      const phase = currentId ? s.phases.find(p => inProject(p) && p.id === currentId)
        : s.phases.find(p => projectId && inProject(p) && p.status === 'active');

      // MARK:stage-summary-budget — 先给约束留位，再把剩余字数分给非空段，短段余量可复用。
      const lines = ['【阶段总结 · 自动】'];
      const constraint = '⑧ 约束 ' + [clip(find(s.projects, projectId)?.path, 240),
        '不读写 agent.cordis.yml / views.json / memory.db'].filter(Boolean).join('；');
      const sections = [
        ['① 目标', [clip(room.protocol, 60), ...users.map(m => sentences(m.text)[0])]],
        ['② 决策', decisions],
        ['③ 文件', [...files]],
        ['④ 踩坑', failures],
        ['⑤ 待办', [...titles(s.proposals, 'pending', '提案·'), ...titles(s.tasks, 'blocked', '任务·')]],
        ['⑥ 状态', replies.slice(-3).map(m => (find(s.agents, m.agentId)?.name || m.agentName || m.agentId || 'agent') + '：' + clip(m.text, 40))],
        ['⑦ 下一步', [orch?.round != null && orch.maxRounds != null && '轮次 ' + orch.round + '/' + orch.maxRounds, phase?.goal]],
      ].map(([label, values]) => [label, values.filter(Boolean).join('；')]).filter(([, body]) => body);
      let budget = 1200 - lines[0].length - constraint.length - 1;
      const sizes = sections.map(([label, body]) => label.length + 2 + body.length).sort((a, b) => a - b);
      let limit = budget;
      for (const [i, size] of sizes.entries()) {
        limit = Math.floor(budget / (sizes.length - i));
        if (size >= limit) break;
        budget -= size;
      }
      for (const [label, body] of sections) lines.push(label + ' ' + clip(body, limit - label.length - 2));
      const text = [...lines, constraint].join('\n');
      const summary = { id: short('sum'), projectId, phaseId, text, messageCount: recent.length, createdAt: now() };
      s.summaries.push(summary);
      if (s.summaries.length > 100) s.summaries = s.summaries.slice(-100);
      room.lastSummaryAt = summary.createdAt;
      room.updatedAt = now();
      // MARK:room-host / MARK:stage-summary — 主持人名下独立保存摘要，保留 summaryId。
      room.messages.push({ id: short('msg'), kind: 'summary', agentId: getRoomHostId(room), projectId, phaseId, text, status: 'done', prompt: '', createdAt: now(), updatedAt: now(), summaryId: summary.id });
      // MARK:auto-archive — 硬截断已移除：消息交给 archiveOldMessages 按 keepDays/keepCount 分离，
      // 不再 slice(-300) 直接丢历史。归档在写入后由 _afterRoomWrite 触发。
      return summary;
    }, 'room.summary', { projectId: input.projectId, phaseId: input.phaseId });
    _afterRoomWrite(1);
    if (result.projectId) await appendProjectLog(result.projectId, 'room.summary', { summaryId: result.id, phaseId: result.phaseId, messages: result.messageCount });
    return result;
  }

  // MARK:semantic-recall — 按与 query 的相似度从会议室全部历史（上限 300 条）里召回 top-K。
  // 只读、不落盘、不调网络；切词结果按消息 id 缓存在内存（正文变了就重算，消息被裁掉时顺带清理）。
  // 过滤口径与 buildRoomPrompt 一致：不要 system 播报 / 阶段总结；另外不要 running/pending 占位
  // 和 failed（正文是报错）。excludeIds 用来剔除本轮刚入库的用户消息。
  // MARK:project-scoped-recall — 召回按 projectId 严格过滤（m.projectId === projectId），
  // 52 条早期无 projectId 消息默认排除，仅显式传 includeGlobal=true 时作为逃生门放行。
  const recallTfCache = new Map();
  async function recallMessages({ query, limit = 5, minScore = 0.05, excludeIds = [], projectId = '', includeGlobal = false } = {}) {
    const q = String(query == null ? '' : query);
    if (!q.trim()) return [];
    const s = await load();
    const room = s.rooms?.[0];
    const all = room?.messages || [];
    const skip = new Set((Array.isArray(excludeIds) ? excludeIds : [excludeIds]).filter(Boolean));
    const pid = String(projectId || '').trim();
    const scoped = Boolean(pid) && room?.projectScopedRecall !== false;
    const allowGlobal = Boolean(includeGlobal === true);
    const pool = all.filter((m) => {
      if (!m || skip.has(m.id) || m.kind === 'system' || m.summaryId) return false;
      if (m.status === 'running' || m.status === 'pending' || m.status === 'failed') return false;
      if (scoped) {
        const mp = String(m.projectId || '').trim();
        if (mp !== pid && !(allowGlobal && !mp)) return false;
      }
      return true;
    });
    if (recallTfCache.size > all.length + 50) {
      const alive = new Set(all.map((m) => m && m.id));
      for (const id of recallTfCache.keys()) if (!alive.has(id)) recallTfCache.delete(id);
    }
    const min = Number.isFinite(Number(minScore)) ? Number(minScore) : 0.05;
    const normalize = room?.l1NormalizeEnabled !== false;
    const ranked = rankRecall(pool, q, { limit, minScore: min, tfCache: recallTfCache, normalize });
    return structuredClone(ranked.map(({ msg, score }) => ({ ...slimMsg(msg), score: Math.round(score * 1000) / 1000 })));
  }

  // MARK:auto-archive — 每写 20 条触发一次自动归档（fire-and-forget，不阻塞写入）。
  // 背景：原来这里只有 `slice(-300)` 硬截断，被截掉的消息**直接丢了**（archiveOldMessages
  // 写好但从没被调用过）。现在改成「先归档再截断」：appendRoomMessage 不再自己截断，
  // 交给 archiveOldMessages 按 keepDays:7 / keepCount:200 分离，并写进 archive/room-YYYY-MM.jsonl。
  // 归档失败只吞掉，绝不影响 appendRoomMessage 的返回值。
  let _appendSinceArchive = 0;
  // MARK:after-room-write — 会议室三个写入入口（摘要/批量/回复）统一走这里，
  // 达到阈值就 fire-and-forget 触发归档，绝不因为归档失败影响写入。
  function _afterRoomWrite(n = 1) {
    _appendSinceArchive += n;
    if (_appendSinceArchive >= 20) {
      _appendSinceArchive = 0;
      archiveOldMessages({ keepDays: 7, keepCount: 200 }).catch(() => {});
    }
  }
  async function appendRoomMessage(input = {}) {
    const msg = await mutate((s) => {
      const room = s.rooms[0];
      const m = buildRoomMessageRecord(input);
      room.messages.push(m);
      room.updatedAt = now();
      return m;
    }, 'room.message', { kind: input.kind, agentId: input.agentId });

    _afterRoomWrite(1);
    return msg;
  }

  // MARK:write-coalesce-batch — 并行开场批量写入 N 条占位消息，一次 mutate / 一次写盘完成。
  async function appendRoomMessages(inputs = []) {
    const list = Array.isArray(inputs) ? inputs : [];
    if (list.length === 0) return [];
    return mutate((s) => {
      const room = s.rooms[0];
      const out = [];
      for (const input of list) {
        const msg = buildRoomMessageRecord(input);
        room.messages.push(msg);
        out.push(msg);
      }
      // MARK:auto-archive — 硬截断已移除：消息交给 archiveOldMessages 按 keepDays/keepCount 分离，
      // 不再 slice(-300) 直接丢历史。归档在写入后由 _afterRoomWrite 触发。
      room.updatedAt = now();
      return out;
    }, 'room.messages.batch', { count: list.length });
    _afterRoomWrite(list.length);
  }

  async function updateRoomMessage(input = {}) {
    return mutate((s) => {
      const room = s.rooms[0];
      const msg = room.messages.find((m) => m.id === input.id);
      if (!msg) throw new Error('room message not found');
      if (input.onlyIfStatus && msg.status !== input.onlyIfStatus) return msg;
      Object.assign(msg, summaryFields(input)); // MARK:stage-summary
      if (input.text !== undefined) msg.text = asText(input.text, 50000);
      if (input.status !== undefined) msg.status = input.status;
      if (input.prompt !== undefined) {
        const packed = packPrompt(input.prompt, msg.status);
        msg.prompt = packed.prompt;
        if (packed.promptHash) {
          msg.promptHash = packed.promptHash;
          msg.promptBytes = packed.promptBytes;
        }
      }
      if (Array.isArray(input.proposals)) msg.proposals = input.proposals.map((x) => asText(x, 200));
      // MARK:mentions — agent 回复里的 @agt_xxx / [NEXT:...] 提取出来单独存，
      // UI 可以高亮"谁点了谁"，编排也能据此决定下一轮该叫谁。
      if (Array.isArray(input.mentions)) msg.mentions = input.mentions.map((x) => asText(x, 40)).filter(Boolean);
      // MARK:host-audit — P0-1 写入宿主审计结果。
      if (input.audit !== undefined) msg.audit = input.audit;
      if (Array.isArray(input.toolCalls)) msg.toolCalls = input.toolCalls;
      if (Number.isFinite(input.turns)) msg.turns = input.turns;
      msg.updatedAt = now();
      room.updatedAt = now();
      return msg;
    }, 'room.message.update', { id: input.id, status: input.status });
  }

  // MARK:write-coalesce-turn — 单次原子 mutate 同时完成「更新消息状态 + 写入全部提案」；
  // 依赖 mutate 的 structuredClone 事务：消息不存在、状态不匹配或写盘失败时提案一律不落盘，杜绝孤儿提案。
  async function completeRoomMessage(input = {}) {
    const rawProposals = Array.isArray(input.proposalItems) ? input.proposalItems : [];
    const { msg, createdProposals, proposalErrors } = await mutate((s) => {
      const room = s.rooms[0];
      const msg = room.messages.find((m) => m.id === input.id);
      if (!msg) throw new Error('room message not found');
      if (input.onlyIfStatus && msg.status !== input.onlyIfStatus) {
        return { msg, createdProposals: [], proposalErrors: [] };
      }
      Object.assign(msg, summaryFields(input)); // MARK:stage-summary
      if (input.text !== undefined) msg.text = asText(input.text, 50000);
      if (input.status !== undefined) msg.status = input.status;
      if (input.prompt !== undefined) {
        const packed = packPrompt(input.prompt, msg.status);
        msg.prompt = packed.prompt;
        if (packed.promptHash) {
          msg.promptHash = packed.promptHash;
          msg.promptBytes = packed.promptBytes;
        }
      }
      const createdProposals = [];
      const proposalErrors = [];
      for (const item of rawProposals) {
        try {
          const proposal = buildProposalRecord(s, item);
          s.proposals.push(proposal);
          createdProposals.push(proposal);
        } catch (e) {
          proposalErrors.push(String(e?.message || e));
        }
      }
      if (Array.isArray(input.proposals)) {
        msg.proposals = input.proposals.map((x) => asText(x, 200));
      } else if (input.proposalItems !== undefined) {
        msg.proposals = createdProposals.map((p) => p.title);
      }
      if (Array.isArray(input.mentions)) msg.mentions = input.mentions.map((x) => asText(x, 40)).filter(Boolean);
      if (input.audit !== undefined) msg.audit = input.audit;
      if (Array.isArray(input.toolCalls)) msg.toolCalls = input.toolCalls;
      if (Number.isFinite(input.turns)) msg.turns = input.turns;
      msg.updatedAt = now();
      room.updatedAt = now();
      return { msg, createdProposals, proposalErrors };
    }, 'room.message.complete', { id: input.id, status: input.status, proposals: rawProposals.length });
    for (const p of createdProposals) {
      await appendProjectLog(p.projectId, 'proposal.create', { proposalId: p.id, title: p.title, kind: p.kind });
    }
    return { message: msg, createdProposals, proposalErrors };
  }

  // MARK:reply-atomic — 原来 index.js 里先 roomSnapshot 再 updateRoomMessage 有 TOCTOU 竞态，
  // 且只能搜到最后 60 条；合并成单次原子 mutate，并发回填同一 agent 不会互相覆盖。
  // MARK:write-coalesce-turn — 可选传入 proposalItems 在同一次原子 mutate 内一并落盘，失败整批回滚。
  async function replyRoomMessage(input = {}) {
    const rawProposals = Array.isArray(input.proposalItems) ? input.proposalItems : [];
    const { msg, createdProposals } = await mutate((s) => {
      const room = s.rooms[0];
      const agentId = asText(input.agentId, 80).trim();
      if (!agentId) throw new Error('agentId is required');
      const replyText = asText(input.text, 50000).trim();
      if (!replyText) throw new Error('reply text is required');
      const proposals = Array.isArray(input.proposals) ? input.proposals.map((x) => asText(x, 200)) : [];
      const mentions = Array.isArray(input.mentions) ? input.mentions.map((x) => asText(x, 40)).filter(Boolean) : [];
      const status = input.status || 'done';
      let pending = null;
      for (let i = room.messages.length - 1; i >= 0; i--) {
        const m = room.messages[i];
        if (m.kind === 'agent' && m.agentId === agentId && m.status === 'pending') { pending = m; break; }
      }
      let outMsg;
      if (pending) {
        pending.text = replyText;
        pending.status = status;
        pending.proposals = proposals;
        if (mentions.length) pending.mentions = mentions;
        pending.prompt = '';
        pending.updatedAt = now();
        room.updatedAt = now();
        outMsg = pending;
      } else {
        const msg = {
          id: short('msg'),
          kind: 'agent',
          agentId,
          projectId: asText(input.projectId, 80),
          phaseId: asText(input.phaseId, 80),
          round: Number(input.round) || 0,
          proposals,
          mentions,
          text: replyText,
          status,
          prompt: '',
          createdAt: now(), updatedAt: now(),
        };
        room.messages.push(msg);
        // MARK:auto-archive — 硬截断已移除：消息交给 archiveOldMessages 按 keepDays/keepCount 分离，
        // 不再 slice(-300) 直接丢历史。归档在写入后由 _afterRoomWrite 触发。
        room.updatedAt = now();
        outMsg = msg;
      }
      Object.assign(outMsg, summaryFields(input)); // MARK:stage-summary
      const createdProposals = [];
      for (const item of rawProposals) {
        try {
          const proposal = buildProposalRecord(s, item);
          s.proposals.push(proposal);
          createdProposals.push(proposal);
        } catch {}
      }
      return { msg: outMsg, createdProposals };
    }, 'room.reply', { agentId: input.agentId, proposals: rawProposals.length });
    _afterRoomWrite(1);   // 成员回复也算一次写入
    for (const p of createdProposals) {
      await appendProjectLog(p.projectId, 'proposal.create', { proposalId: p.id, title: p.title, kind: p.kind });
    }
    return msg;
  }

  async function setRoomMembers(input = {}) {
    return mutate((s) => {
      const room = s.rooms[0];
      // MARK:members-dedup — 去重成员 id，避免前端重复勾选或单轮重复召集同一个 agent。
      const ids = Array.isArray(input.agentIds) ? [...new Set(input.agentIds.filter((id) => s.agents.some((a) => a.id === id)))] : room.memberAgentIds;
      room.memberAgentIds = ids;
      if (ids.length && !ids.includes(room.hostAgentId)) {
        room.hostAgentId = ids[0];
      }
      room.updatedAt = now();
      return room;
    }, 'room.members', {});
  }

  // MARK:room-host — 切换房间主持人并对 memberAgentIds 做环形轮转（[A,B,C,D] 切到 C -> [C,D,A,B]），保持相对顺序不丢人。
  async function setRoomHost(input = {}) {
    return mutate((s) => {
      const room = s.rooms[0];
      const agentId = asText(input.agentId, 80).trim();
      const ids = Array.isArray(room.memberAgentIds) ? [...room.memberAgentIds] : [];
      const idx = ids.indexOf(agentId);
      if (!agentId || idx === -1) {
        throw new Error('host agent must be in room memberAgentIds: ' + (agentId || '(empty)'));
      }
      room.memberAgentIds = [...ids.slice(idx), ...ids.slice(0, idx)];
      room.hostAgentId = agentId;
      room.updatedAt = now();
      return room;
    }, 'room.host', { agentId: input.agentId });
  }

  // MARK:room-archive — 按 keepDays / keepCount 归档旧消息到 <stateDir>/archive/room-YYYY-MM.jsonl；
  // 满足任一条件（超过 keepDays 天 或 位次在最近 keepCount 之外）即归档，running/stopping 永不归档。
  async function archiveOldMessages({ keepDays = 7, keepCount = 200 } = {}) {
    const days = Number.isFinite(Number(keepDays)) ? Math.max(0, Number(keepDays)) : 7;
    const count = Number.isFinite(Number(keepCount)) ? Math.max(0, Math.floor(Number(keepCount))) : 200;
    const cutoffMs = Date.now() - days * 86400_000;
    const archiveDir = join(base, 'archive');
    const isActive = (m) => m && (m.status === 'running' || m.status === 'stopping');
    const monthKeyFor = (m) => {
      const ts = Date.parse(m?.createdAt || '');
      return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 7) : now().slice(0, 7);
    };
    const splitMessages = (msgs) => {
      const list = Array.isArray(msgs) ? msgs : [];
      const keepStart = Math.max(0, list.length - count);
      const toArchive = [];
      const kept = [];
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (isActive(m)) { kept.push(m); continue; }
        const ts = Date.parse(m.createdAt || '');
        const isExpired = Number.isFinite(ts) && ts < cutoffMs;
        const isBeyondCount = i < keepStart;
        if (isExpired || isBeyondCount) toArchive.push(m);
        else kept.push(m);
      }
      return { toArchive, kept };
    };

    // 先做只读预检：无可归档消息时跳过空写盘，只检查历史 .jsonl 压缩
    const cur = await load();
    const pre = splitMessages(cur.rooms?.[0]?.messages);
    if (pre.toArchive.length === 0) {
      const compressed = await compressOldArchives(archiveDir, 30);
      return { archived: 0, freedBytes: 0, files: [], compressed };
    }

    const res = await mutate(async (draft) => {
      const room = draft.rooms?.[0];
      if (!room || !Array.isArray(room.messages)) return { archived: 0, freedBytes: 0, files: [] };
      const { toArchive, kept } = splitMessages(room.messages);
      if (toArchive.length === 0) return { archived: 0, freedBytes: 0, files: [] };

      await mkdir(archiveDir, { recursive: true });
      const byMonth = new Map();
      for (const m of toArchive) {
        const ym = monthKeyFor(m);
        if (!byMonth.has(ym)) byMonth.set(ym, []);
        byMonth.get(ym).push(JSON.stringify(m));
      }
      const files = [];
      for (const [ym, lines] of byMonth.entries()) {
        const fileName = `room-${ym}.jsonl`;
        await appendFile(join(archiveDir, fileName), lines.join('\n') + '\n', 'utf8');
        files.push(fileName);
      }

      const beforeBytes = Buffer.byteLength(JSON.stringify(draft, null, 2), 'utf8');
      room.messages = kept;
      room.updatedAt = now();
      const afterBytes = Buffer.byteLength(JSON.stringify(draft, null, 2), 'utf8');
      const freedBytes = Math.max(0, beforeBytes - afterBytes);
      return { archived: toArchive.length, freedBytes, files };
    }, 'room.archive', { keepDays: days, keepCount: count });

    const compressed = await compressOldArchives(archiveDir, 30);
    return { ...res, compressed };
  }

  // MARK:shadow-whitelist — 白名单放行 projectId / confidence / signals / calibrated，防止 Shadow 写盘时静默丢字段。
  async function appendRouteShadow(entry = {}) {
    await ensure();
    const sig = entry.signals && typeof entry.signals === 'object' && !Array.isArray(entry.signals)
      ? {
          firstLineStrong: Boolean(entry.signals.firstLineStrong),
          bodyOnly: Boolean(entry.signals.bodyOnly),
          pathFallback: Boolean(entry.signals.pathFallback),
          conflict: Boolean(entry.signals.conflict),
          r0: Boolean(entry.signals.r0),
        }
      : null;
    const rec = {
      ts: entry.ts || now(),
      entry: asText(entry.entry, 40),
      projectId: asText(entry.projectId, 80),
      text: asText(entry.text, 80),
      dims: entry.dims || {},
      rule: asText(entry.rule, 16),
      suggested: Array.isArray(entry.suggested) ? entry.suggested : [],
      reason: asText(entry.reason, 200),
      needsClarify: Boolean(entry.needsClarify),
      confidence: asText(entry.confidence, 16),
      signals: sig,
      calibrated: Boolean(entry.calibrated),
      actual: entry.actual === 'manual' ? 'manual' : (Array.isArray(entry.actual) ? entry.actual : []),
    };
    await appendFile(routeShadowPath, JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  }

  // MARK:role-recall-default — 允许通过 POST /api/room 手动开关 semanticRecall / autoRouteEnabled 及调整召回参数。
  async function updateRoomSettings(input = {}) {
    return mutate((s) => {
      const room = s.rooms[0];
      if (typeof input.semanticRecall === 'boolean') {
        room.semanticRecall = input.semanticRecall;
        room.semanticRecallMigrated = true;
      }
      if (typeof input.autoRouteEnabled === 'boolean') {
        room.autoRouteEnabled = input.autoRouteEnabled;
      }
      if (typeof input.l1NormalizeEnabled === 'boolean') {
        room.l1NormalizeEnabled = input.l1NormalizeEnabled;
      }
      if (typeof input.projectScopedRecall === 'boolean') {
        room.projectScopedRecall = input.projectScopedRecall;
      }
      if (typeof input.includeGlobalHistory === 'boolean') {
        room.includeGlobalHistory = input.includeGlobalHistory;
      }
      if (typeof input.sharedContextBaseEnabled === 'boolean') {
        room.sharedContextBaseEnabled = input.sharedContextBaseEnabled;
      }
      if (typeof input.pinnedKbCardEnabled === 'boolean') {
        room.pinnedKbCardEnabled = input.pinnedKbCardEnabled;
      }
      const hasFinite = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
      if (hasFinite(input.contextLimit)) {
        room.contextLimit = Math.max(2, Math.min(20, Number(input.contextLimit)));
      }
      if (hasFinite(input.contextMsgChars)) {
        room.contextMsgChars = Math.max(200, Math.min(6000, Number(input.contextMsgChars)));
      }
      if (hasFinite(input.recallMsgChars)) {
        room.recallMsgChars = Math.max(200, Math.min(2000, Number(input.recallMsgChars)));
      }
      if (hasFinite(input.leadContextLimit)) {
        room.leadContextLimit = Math.max(2, Math.min(20, Number(input.leadContextLimit)));
      }
      if (input.leadContextMsgChars === null || input.leadContextMsgChars === 0) {
        delete room.leadContextMsgChars;
      } else if (hasFinite(input.leadContextMsgChars)) {
        room.leadContextMsgChars = Math.max(120, Math.min(6000, Number(input.leadContextMsgChars)));
      }
      if (hasFinite(input.mentionMsgChars)) {
        room.mentionMsgChars = Math.max(200, Math.min(6000, Number(input.mentionMsgChars)));
      }
      if (Number.isFinite(Number(input.recallTopK))) {
        room.recallTopK = Math.max(1, Math.min(20, Number(input.recallTopK)));
      }
      if (Number.isFinite(Number(input.recallMinScore))) {
        room.recallMinScore = Math.max(0, Math.min(1, Number(input.recallMinScore)));
      }
      room.updatedAt = now();
      return room;
    }, 'room.settings', {});
  }

  // ============ 分区 4/4 派生视图：snapshot / summary / roomSnapshot / roomAttention ======

  async function snapshot() {
    const s = await load();
    const copy = JSON.parse(JSON.stringify(s));
    copy.agents = (copy.agents || []).map((a) => ({ ...a, status: deriveAgentStatus(s, a) }));
    return copy;
  }

  async function summary() {
    const s = await load();
    // MARK:snapshot-clone — 返回深拷贝视图，防止调用方直接修改内存 cache 绕过 mutate。
    return structuredClone({
      version: s.version, schemaVersion: s.schemaVersion, updatedAt: s.updatedAt,
      counts: {
        projects: s.projects.filter((p) => p.status !== 'archived').length,
        agents: s.agents.length,
        tasks: s.tasks.length,
        // MARK:agent-admin-guard — 原来把任何 queued 都算 running，于是同一个响应里
        // agent.status 已派生回 idle、counts.running 却还挂着僵尸。统一用 isActiveRun。
        running: s.runs.filter((r) => isActiveRun(r)).length,
      },
      projects: s.projects, agents: s.agents.map((a) => ({ ...a, status: deriveAgentStatus(s, a) })), providers: s.providers, phases: s.phases, proposals: s.proposals.slice(-50), summaries: s.summaries.slice(-20), handoffs: s.handoffs.slice(-50), rooms: s.rooms.map((r) => ({ ...r, messages: r.messages.slice(-30).map(slimMsg) })),
      tasks: s.tasks.slice().sort((a, b) => a.priority.localeCompare(b.priority) || String(b.updatedAt).localeCompare(String(a.updatedAt))),
      runs: s.runs.slice(-30).reverse(),
    });
  }

  async function roomSnapshot() {
    const s = await load();
    const room = s.rooms[0];
    return structuredClone({
      room: {
        ...room,
        // MARK:slim-messages — 只返 60 条（前端也只渲染 slice(-60)），并剥掉 prompt。
        messages: room.messages.slice(-60).map(slimMsg),
        members: room.memberAgentIds
          .map((id) => s.agents.find((a) => a.id === id))
          .filter(Boolean)
          .map((a) => ({ ...a, status: deriveAgentStatus(s, a) })),
      },
      providers: s.providers,
      agents: s.agents.map((a) => ({ ...a, status: deriveAgentStatus(s, a) })),
      // MARK:snapshot-projects — roomSnapshot 原来不返回 projects，导致 /api/room 的
      // projects 字段永远是 undefined：前端 projects() 拿到空数组、任务表单里的
      // projectOf() 查不到项目名、按项目过滤的 agent 下拉也随之失效。
      projects: s.projects,
      phases: s.phases,
      proposals: s.proposals.slice(-50),
      summaries: s.summaries.slice(-20),
      handoffs: s.handoffs.slice(-50),
    });
  }

  // MARK:room-messages-tail — P1-4 轻量只读尾部消息接口，供串行队列在每个 agent 前刷新历史，
  // 避免反复全量 structuredClone roomSnapshot（projects/agents/providers/proposals/handoffs）。
  async function roomMessagesTail(limit = 60) {
    const s = await load();
    const room = s.rooms[0];
    const n = Math.max(1, Math.min(200, Number(limit) || 60));
    return structuredClone((room?.messages || []).slice(-n).map(slimMsg));
  }

  // MARK:serial-delta — Phase 2.2 串行链增量拉取：只取 sinceId 之后新增的消息（通常 1 条），
  // 若 sinceId 已滑出窗口则退回全尾，供 startSerialSend 复用上一轮底座而不重剪前 N-1 条。
  async function roomMessagesDelta({ sinceId = '', limit = 60 } = {}) {
    const s = await load();
    const msgs = s.rooms?.[0]?.messages || [];
    const n = Math.max(1, Math.min(200, Number(limit) || 60));
    const anchor = String(sinceId || '').trim();
    if (anchor) {
      const idx = msgs.findIndex((m) => m && m.id === anchor);
      if (idx >= 0) {
        return { mode: 'delta', messages: structuredClone(msgs.slice(idx + 1).map(slimMsg)) };
      }
    }
    return { mode: 'full', messages: structuredClone(msgs.slice(-n).map(slimMsg)) };
  }

  // MARK:room-attention — 独立统计会议室中需要人工介入（needsYou）/ 运行中（working）/ 已完成（done）
  // 的 agent 消息，不改动 roomSnapshot() / summary() 的现有返回结构。
  const NEEDS_YOU_STATUSES = new Set(['failed', 'stopped', 'loop_broken', 'pending']);
  async function roomAttention() {
    const s = await load();
    const room = s.rooms?.[0];
    const needsYou = [];
    const working = [];
    let done = 0;
    for (const m of room?.messages || []) {
      if (!m || m.kind !== 'agent') continue;
      const hasAuditFlags = Array.isArray(m.audit?.flags) && m.audit.flags.length > 0;
      if (NEEDS_YOU_STATUSES.has(m.status) || hasAuditFlags) {
        needsYou.push(m.id);
      } else if (m.status === 'running') {
        working.push(m.id);
      } else {
        done++;
      }
    }
    return { needsYou, working, done };
  }

  // MARK:lightweight-summary-check — 仅读取内存态 room 的三个必要字段判断是否到达自动总结阈值，
  // 取代原先调用全量 roomSnapshot()（全库 structuredClone + deriveAgentStatus + 裁剪消息）。
  async function shouldSummarizeRoom() {
    const s = await load();
    const room = s.rooms?.[0];
    if (!room) return { should: false, recent: 0, threshold: 8 };
    const threshold = Number(room.summaryEveryMessages) || 8;
    const since = room.lastSummaryAt || '';
    const msgs = room.messages || [];
    let recent = 0;
    for (let i = 0; i < msgs.length; i++) {
      if (!since || String(msgs[i]?.createdAt || '') > since) recent++;
    }
    return { should: recent >= threshold, recent, threshold };
  }

  return { base, statePath, logPath, routeShadowPath, logRoot: LOG_ROOT, load, snapshot, save, summary, upsertProject, upsertAgent, createTask, updateTask, dispatchTask, startRun, finishRun, roomSnapshot, roomMessagesTail, roomMessagesDelta, recallMessages, roomAttention, shouldSummarizeRoom, appendRoomMessage, appendRoomMessages, updateRoomMessage, completeRoomMessage, replyRoomMessage, setRoomMembers, setRoomHost, updateRoomSettings, appendRouteShadow, setRoomRun, reconcileOnStartup, createHandoff, updateHandoff, appendProjectLog, upsertPhase, createProposal, decideProposal, summarizeRoom, archiveOldMessages }; 
}

// MARK:project-context-inject — 单点攻坚读取项目根上下文文件，硬截断 2 KB 注入任务 prompt；
// 文件缺失或读失败一律静默跳过，绝不抛错、不刷屏警告。
export const PROJECT_CONTEXT_FILE = '.project-context.md';
export const PROJECT_CONTEXT_MAX_BYTES = 2048;
export const KB_INDEX_DEFAULT_PATH = process.platform === 'win32' ? 'D:\\work-0\\知识库\\00-总索引.md' : '';
export const KB_CARD_MAX_BYTES = 1024;
export const PINNED_CARD_MAX_BYTES = 3072;
export const KB_INDEX_CARD_ID = 'kb_index_card';

export function truncateUtf8Bytes(input, maxBytes = PROJECT_CONTEXT_MAX_BYTES) {
  const str = String(input == null ? '' : input);
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (!str || limit <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= limit) return str;
  let end = limit;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

// MARK:pinned-card — 从 Obsidian 知识库 00-总索引.md 抽取目录索引卡（≤1 KB，只留项目/台账双链与结构索引，不带正文）。
export function extractKbDirectoryCard(markdown, maxBytes = KB_CARD_MAX_BYTES) {
  const raw = String(markdown == null ? '' : markdown).replace(/\r\n/g, '\n');
  if (!raw.trim()) return '';
  const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, '');
  const lines = body.split('\n');
  const out = [];
  let section = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^##\s+/.test(line)) {
      section = line;
      if (/四工程卡片清单|数据库/.test(line)) out.push(line);
      continue;
    }
    if (/四工程卡片清单/.test(section) && /^\*\*/.test(line)) {
      out.push(line);
    } else if (/数据库/.test(section) && /^\|/.test(line) && /\[\[/.test(line)) {
      out.push(line);
    }
  }
  return truncateUtf8Bytes(out.join('\n'), maxBytes).trim();
}

// MARK:channel-ab-freshness — 通道 A/B 消费前 mtimeMs:size 校验：不一致即标 stale 并拒用旧块，改用通道 A 重读。
export function consumeVerifiedBlockSync(block, { maxBytes = 65536, statSyncFn = statSync, readFileSyncFn = readFileSyncFs } = {}) {
  if (!block || typeof block !== 'object' || !block.path) {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: 0, size: 0, text: '', reason: 'missing_path' };
  }
  let st;
  try {
    st = statSyncFn(block.path);
  } catch {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: 0, size: 0, text: '', reason: 'stat_failed' };
  }
  const curMtime = Number(st.mtimeMs);
  const curSize = Number(st.size);
  const matches = !block.dirty && curMtime === Number(block.mtimeMs) && curSize === Number(block.size);
  if (matches) {
    return {
      ok: true,
      stale: false,
      rejectedOld: false,
      channel: block.channel || 'A',
      mtimeMs: curMtime,
      size: curSize,
      text: String(block.text == null ? '' : block.text),
    };
  }
  try {
    const raw = readFileSyncFn(block.path, 'utf8');
    const fresh = truncateUtf8Bytes(raw, maxBytes).trim();
    return {
      ok: true,
      stale: true,
      rejectedOld: true,
      channel: 'A',
      mtimeMs: curMtime,
      size: curSize,
      text: fresh,
      reason: 'mtime_or_size_mismatch',
    };
  } catch {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: curMtime, size: curSize, text: '', reason: 'reread_failed' };
  }
}

export async function verifyAndRefreshBlock(block, { maxBytes = 65536, statFn = stat, readFn = readFile } = {}) {
  if (!block || typeof block !== 'object' || !block.path) {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: 0, size: 0, text: '', reason: 'missing_path' };
  }
  let st;
  try {
    st = await statFn(block.path);
  } catch {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: 0, size: 0, text: '', reason: 'stat_failed' };
  }
  const curMtime = Number(st.mtimeMs);
  const curSize = Number(st.size);
  const matches = !block.dirty && curMtime === Number(block.mtimeMs) && curSize === Number(block.size);
  if (matches) {
    return {
      ok: true,
      stale: false,
      rejectedOld: false,
      channel: block.channel || 'A',
      mtimeMs: curMtime,
      size: curSize,
      text: String(block.text == null ? '' : block.text),
    };
  }
  try {
    const raw = await readFn(block.path, 'utf8');
    const fresh = truncateUtf8Bytes(raw, maxBytes).trim();
    return {
      ok: true,
      stale: true,
      rejectedOld: true,
      channel: 'A',
      mtimeMs: curMtime,
      size: curSize,
      text: fresh,
      reason: 'mtime_or_size_mismatch',
    };
  } catch {
    return { ok: false, stale: true, rejectedOld: true, channel: 'A', mtimeMs: curMtime, size: curSize, text: '', reason: 'reread_failed' };
  }
}

const pinnedBlockCache = new Map();

async function readBoundedFileWithStat(filePath, maxBytes) {
  let st;
  try {
    st = await stat(filePath);
  } catch {
    return null;
  }
  const mtimeMs = Number(st.mtimeMs);
  const size = Number(st.size);
  const cacheKey = `${filePath}:${maxBytes}`;
  const cached = pinnedBlockCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached;
  }
  let fh;
  try {
    fh = await open(filePath, 'r');
    const readCap = Math.max(maxBytes, 8192);
    const buf = Buffer.alloc(readCap + 4);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (!bytesRead) return null;
    let end = Math.min(bytesRead, readCap);
    if (bytesRead > readCap) {
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
    }
    const rawText = buf.subarray(0, end).toString('utf8');
    const text = truncateUtf8Bytes(rawText, maxBytes).trim();
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 12);
    const entry = { path: filePath, channel: 'A', mtimeMs, size, hash, text, rawText };
    pinnedBlockCache.set(cacheKey, entry);
    return entry;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// MARK:pinned-card — 扩展 readProjectContext 为 readPinnedContext(project)：
// 组合 .project-context.md (<=2 KB) 与 Obsidian 00-总索引.md 目录卡 (<=1 KB)，按 mtimeMs:size 缓存且不带正文。
export async function readPinnedContext(project, { kbIndexPath, maxProjectBytes = PROJECT_CONTEXT_MAX_BYTES, maxKbBytes = KB_CARD_MAX_BYTES } = {}) {
  const dir = String(project?.path || '').trim();
  const blocks = [];
  let projectContext = '';
  if (dir && maxProjectBytes > 0) {
    const ctxPath = join(dir, PROJECT_CONTEXT_FILE);
    const entry = await readBoundedFileWithStat(ctxPath, maxProjectBytes);
    if (entry && entry.text) {
      projectContext = entry.text;
      blocks.push({
        blockType: 'pinned_card',
        blockId: PROJECT_CONTEXT_FILE,
        path: ctxPath,
        channel: 'A',
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        hash: entry.hash,
        maxBytes: maxProjectBytes,
        text: projectContext,
      });
    }
  }
  const kbPath = String(kbIndexPath !== undefined ? kbIndexPath : (process.env.DSH_KB_INDEX_PATH ?? KB_INDEX_DEFAULT_PATH)).trim();
  let kbCard = '';
  if (kbPath && maxKbBytes > 0) {
    // 00-总索引.md 通常约 2 KB，先读全本文件再抽取纯目录卡并硬截 <= 1 KB（不含正文）。
    const entry = await readBoundedFileWithStat(kbPath, 8192);
    if (entry && entry.rawText) {
      kbCard = extractKbDirectoryCard(entry.rawText, maxKbBytes);
      if (kbCard) {
        blocks.push({
          blockType: 'pinned_card',
          blockId: KB_INDEX_CARD_ID,
          path: kbPath,
          channel: 'A',
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          hash: createHash('sha256').update(kbCard).digest('hex').slice(0, 12),
          maxBytes: maxKbBytes,
          text: kbCard,
        });
      }
    }
  }
  const combined = truncateUtf8Bytes([
    projectContext ? `【${PROJECT_CONTEXT_FILE}】\n${projectContext}` : '',
    kbCard ? `【知识库目录索引卡】\n${kbCard}` : '',
  ].filter(Boolean).join('\n\n'), PINNED_CARD_MAX_BYTES);
  return {
    projectContext,
    kbCard,
    text: combined,
    blocks,
    totalBytes: Buffer.byteLength(combined, 'utf8'),
  };
}

export async function readProjectContext(projectPath, maxBytes = PROJECT_CONTEXT_MAX_BYTES) {
  const dir = String(projectPath || '').trim();
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (!dir || limit <= 0) return '';
  let fh;
  try {
    fh = await open(join(dir, PROJECT_CONTEXT_FILE), 'r');
    const buf = Buffer.alloc(limit + 4);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (!bytesRead) return '';
    let end = Math.min(bytesRead, limit);
    if (bytesRead > limit) {
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
    }
    return buf.subarray(0, end).toString('utf8').trim();
  } catch {
    return '';
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

export function buildPrompt({ task, agent, project, projectContext = '' }) {
  const ctx = truncateUtf8Bytes(String(projectContext || '').trim(), PROJECT_CONTEXT_MAX_BYTES).trim();
  return [
    riskPreamble(project),
    '你是「' + agent.name + '」（' + agent.role + '），在项目「' + project.name + '」中执行一个任务。',
    '',
    '项目路径：' + project.path,
    '独立工程日志：' + logPathFor(project),
    '任务：' + task.title,
    ctx ? '\n项目上下文（' + PROJECT_CONTEXT_FILE + '）：\n' + ctx : '',
    task.brief ? '\n背景：\n' + task.brief : '',
    task.acceptance ? '\n验收：\n' + task.acceptance : '',
    '',
    '边界：',
    '- 只在上述项目路径内工作；跨项目需要先回报。',
    '- 不读写人格/长期记忆（agent.cordis.yml、views.json、memory.db），除非用户明确授权。',
    '- 先读现状与相关代码，再动手；保留回滚路径。',
    '- 完成后回报：改动文件、验证结果、风险、回滚方式。',
    '',
    '任务 ID：' + task.id + ' · 运行 ID 将由看板记录。',
  ].filter(Boolean).join('\n');
}

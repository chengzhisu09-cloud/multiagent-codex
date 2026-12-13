import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
// MARK:redline — 对账读取失败只记日志，保留原有回合结果。
import { createStore, riskPreamble, isRoomHost, getRoomHostId, readPinnedContext, readRedlineBaseline } from './store.js';
import { buildRoomPrompt, buildLeadPrompt, prepareSharedRoomBase, appendToSharedRoomBase, buildRecallQuery, providerStatus, resolveProviderRunability, resolveTimeoutMs, runProvider, extractMentions, killAllActive, auditAgentReply, formatAuditWarning, workspaceFingerprint, createTurnLoopDetector, workspaceFingerprintMulti, workspaceFingerprintMultiDetailed } from './providers.js';
// [sync-variants] 变体没有 lib/dsh-lead.js（主仓专有）。这里用 stub 顶替，语义是「本变体不接 DSH lead 通道」。
const askDshLead = async () => ({ ok: false, error: 'dsh-lead not available in this variant' });
const setDshWebUrl = () => {};
const abortActiveDshLead = () => false;
import { createRoomLock, createTaskExecutor, extractProposals, handleRoomReply, stopRoomRun } from './room-ops.js';
import { routeTask } from './router.js';

export const name = 'dsh-multiagent';
export const inject = ['webServer', 'tools'];

const UI = readFileSync(new URL('./ui-client.js', import.meta.url), 'utf8');
const PREFIX = '/dsh-multiagent';
const VERSION = '0.7.0'
const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];

function loadDefineTool() {
  const candidates = [];
  const add = (p) => { if (p) candidates.push(p); };
  add(join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'));
  add(join(homedir(), '.dsh', 'package.json'));
  add(process.env.DSH_HOME ? join(process.env.DSH_HOME, 'package.json') : '');
  for (const p of candidates) {
    try {
      const mod = createRequire(p)('@deepseek-ai/dsh-tools');
      const fn = mod && (mod.defineTool || (mod.default && mod.default.defineTool));
      if (typeof fn === 'function') return fn;
    } catch {}
  }
  return null;
}

function json(res, code, body) {
  if (res.writableEnded) return;
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}


// MARK:reply-atomic — 回填走 room-ops.handleRoomReply → store.replyRoomMessage 单次原子 mutate。
// （extractProposals 与原 replyToAgent 已并入 room-ops.js，HTTP 与 MCP 两条入口共用。）

// MARK:read-body-utf8 — 原来用 `raw += chunk` 拼接 Buffer，中文多字节 UTF-8 被 TCP 拆包时会乱码成 U+FFFD；
// 改为收集 Buffer 后统一 decode，并校验必须为 JSON 对象。
async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) throw new Error('body too large');
    chunks.push(buf);
  }
  if (!total) return {};
  const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed;
}

function findProviderForAgent(providers, agent) {
  if (!agent) return null;
  return (providers || []).find((p) => p.id === agent.providerId || p.id === agent.id) || null;
}

// MARK:work-dirs-helper — 收敛三处重复的 [project.path, provider.workdir, ...provider.addDirs] 拼接。
function providerExtraDirs(provider) {
  return [provider?.workdir, ...(Array.isArray(provider?.addDirs) ? provider.addDirs : [])].filter(Boolean);
}

function collectWorkDirs(project, provider) {
  return [project?.path, ...providerExtraDirs(provider)].filter(Boolean);
}

// MARK:room-host — 主持超时翻倍改为按当前房间主持人判定，不再硬编码 agt_lead。
// MARK:idle-timeout — providers 层已改成「空闲超时（2~10 分钟无输出才杀）+ 硬上限（至少 60 分钟）」。
// 房间层这道 Promise.race 只剩兜底作用：防 providers 层没正确结束（Promise 永不 resolve）。
// 它必须**大于** providers 的硬上限，否则会抢在 providers 前面把还在正常跑的子进程判成失败——
// 之前 agy 干完 772 行的活却返回 "timeout"，就是超时链没对齐造成的。
const TURN_BUDGET_FLOOR_MS = 3900000; // 65 分钟，比 providers 的 60 分钟硬上限多 5 分钟余量
function turnBudgetMs(agent, own, fallback = 180000, room = null) {
  const base = resolveTimeoutMs({ timeoutMs: own, fallback: Number(fallback) || 180000 });
  return Math.max(TURN_BUDGET_FLOOR_MS, (isRoomHost(room, agent?.id) ? base * 2 : base) + 30000);
}

// MARK:store-module-scope — store 原来声明在 apply(ctx) 内部，而 replyToAgent
// 在模块顶层。顶层函数拿不到 apply 的局部变量，调用 /api/room/reply 必抛
// ReferenceError: store is not defined（不是 TDZ，是根本不在作用域）。
// 提到模块作用域后，顶层函数与 apply 内部共用同一个实例。
const store = createStore();

// MARK:route-shadow — Shadow 路由记录（只记录不采用，绝不改变现有派发行为或抛错影响主流程）。
// MARK:shadow-whitelist — 透传 projectId / confidence / signals / calibrated，补齐观测维度与盲区。
async function recordRouteShadow({ entry, projectId = '', text, routeCtx, actual, logger = null }) {
  try {
    const routed = routeTask(text, routeCtx);
    const pid = String(projectId || routeCtx?.project?.id || '').trim();
    await store.appendRouteShadow({
      entry,
      projectId: pid,
      text: String(text || '').slice(0, 80),
      dims: routed.dims,
      rule: routed.rule,
      suggested: routed.suggested,
      reason: routed.reason,
      needsClarify: Boolean(routed.needsClarify),
      confidence: routed.confidence,
      signals: routed.signals,
      calibrated: Boolean(routed.calibrated),
      actual,
    });
  } catch (e) {
    // MARK:shadow-warn — 原来是空 catch，Shadow 落盘失败被静默吞掉，route-shadow.jsonl
    // 可能早已断流而我们毫不知情。改成记一行 warn，仍不影响主流程（Shadow 只观测不决策）。
    // 注：await appendRouteShadow 实测约 13ms，远小于同链路的 store.mutate 与 LLM 调用，保持 await 不改成 fire-and-forget。
    logger?.warn?.('[dsh-multiagent] recordRouteShadow failed: %s', String(e?.message || e));
  }
}

export function apply(ctx) {
  let defineTool = null;
  // MARK:room-lock — 单一锁状态机，取代原 serialBusy / activeOrch / stopRequested / lockHeld / orchLockHeld。
  const roomLock = createRoomLock();
  // MARK:task-executor — 单点攻坚独立执行器（并发上限 2，不占圆桌 roomLock），复用 runProvider / askDshLead 内核。
  const taskExecutor = createTaskExecutor({
    store,
    runProvider,
    askDshLead,
    resolveProviderRunability,
    resolveTimeoutMs,
    logger: ctx.logger,
    maxConcurrent: 2,
  });
  // MARK:turn-loop-detector — P0-2 编排层死循环检测：同 agent+项目+阶段+规范化请求 120s 内重复 3 次且工作区无变化则熔断。
  const turnLoopDetector = createTurnLoopDetector();
  // MARK:startup-reconcile — 重启后收拾残留运行态，下沉到 store 做**单次原子 mutate**。
  // 原来在 index 里逐条 updateRoomMessage：每条全量写盘 + rename，几十条排一长队；
  // 只扫最后 60 条；而且把 pending（桥接消息等人工回填）也标成 failed，
  // 之后 /api/room/reply 就匹配不到了。store.reconcileOnStartup 只收 running。
  store.reconcileOnStartup().then((r) => {
    if (r && (r.fixed || r.orch)) {
      ctx.logger?.info?.('[dsh-multiagent] 启动收口: ' + r.fixed + ' 条消息, orch=' + r.orch);
    }
  }).catch(() => {});
  try { defineTool = loadDefineTool(); } catch {}

  // MARK:dispose-cleanup — 插件热重载或卸载时中止所有活跃子进程、API 请求和 DSH lead 流，防止孤儿进程。
  ctx.on?.('dispose', () => {
    roomLock.requestStop();
    killAllActive();
    abortActiveDshLead();
  });

  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_MULTIAGENT_VERSION__', value: VERSION });
    table.push({ kind: 'script', placement: 'head', text: UI });
  });


  function bridgePlaceholderText(provider, agent) {
    return provider?.kind === 'api'
      ? '等待 ' + (provider.name || agent.name) + ' API Key（设置 ' + (provider.apiKeyEnv || 'API_KEY') + ' 后重试）。'
      : provider?.kind === 'dsh'
        ? 'DSH lead 自动执行器当前不可用；回复可直接回填到会议室。'
        : '等待 ' + (provider?.name || agent.name) + ' 接入。把下面的提示词发到应用/网页，再把回复回填到会议室。';
  }

  function runningPlaceholderText({ isHost, isDsh, provider, agent }) {
    return isHost && isDsh
      ? '正在运行 DSH lead…'
      : (isHost ? '正在运行主持 ' + (provider?.name || agent.name) + '…' : '正在运行 ' + (provider?.name || agent.name) + '…');
  }

  async function startAgentTurn({ agent, provider, codexProvider, project, phaseId, round, prompt, userText = '', timeoutMs, room = null, preCreatedPending = null, preBeforeFingerprint = null, reuseBeforeByDir = null, skipLoopCheck = false }) {
    // MARK:room-host — 解耦「是否当前主持」(isHost) 与「是否走 DSH 会话」(isDsh)：
    // 谁当主持谁拿主持角色与超时翻倍，但执行通道一律走各自 provider（仅 dsh provider 走 askDshLead）。
    const isHost = isRoomHost(room, agent.id);
    const runability = resolveProviderRunability(agent, provider);
    const isDsh = runability.isDsh;
    // MARK:turn-loop-guard — P0-2 编排层死循环检测：入口处按工作区指纹与规范化请求判重，命中直接返回 loop_broken，不启动 provider。
    // MARK:audit-multi-base-wire — 指纹也要覆盖 agent 实际干活的目录，否则跨目录改动检测不到。
    // MARK:serial-fingerprint-reuse — 串行链传入上一成员的 afterByDir 时，直接复用同目录指纹避免重复扫盘；并行模式不传 reuseBeforeByDir。
    const workDirs = collectWorkDirs(project, provider);
    const beforeFpRes = preBeforeFingerprint !== null
      ? { fingerprint: preBeforeFingerprint, byDir: null }
      : await workspaceFingerprintMultiDetailed(workDirs, reuseBeforeByDir ? { reuseByDir: reuseBeforeByDir } : {}).catch(() => ({ fingerprint: '', byDir: null }));
    const beforeFingerprint = beforeFpRes.fingerprint;
    if (!skipLoopCheck) {
      const loopCheck = turnLoopDetector.checkAndRecord({
        agentId: agent.id,
        projectId: project?.id || '',
        phaseId: phaseId || '',
        userText: userText || prompt,
        fingerprint: beforeFingerprint,
      });
      if (loopCheck.broken) {
        const loopErr = '编排层死循环熔断：120 秒内相同请求已连续触发 ' + loopCheck.count + ' 次且工作区无变化，已跳过本次执行。';
        const pending = preCreatedPending || await store.appendRoomMessage({
          kind: 'agent', agentId: agent.id,
          text: loopErr,
          status: 'loop_broken', projectId: project?.id || '', phaseId, round,
        });
        if (project) await store.appendProjectLog(project.id, 'room.loop_broken', { agent: agent.name, provider: provider?.name || agent.name, phaseId, round, count: loopCheck.count });
        return { pending, promise: Promise.resolve({ ok: false, status: 'loop_broken', text: '', error: loopErr, afterByDir: beforeFpRes.byDir }) };
      }
    }
    // MARK:cli-ready-guard — cli 类同样要检查 status === 'ready'，与 orchestrateRoom/runProvider 一致，
    // 否则可执行文件缺失时会先建 running 消息再标 failed，而不是走 pending 桥接。
    const canAuto = runability.canRun;
    if (!canAuto) {
      const pending = preCreatedPending || await store.appendRoomMessage({
        kind: 'agent', agentId: agent.id,
        text: bridgePlaceholderText(provider, agent),
        status: 'pending', prompt, projectId: project?.id || '', phaseId, round,
      });
      if (project) await store.appendProjectLog(project.id, 'room.bridge', { agent: agent.name, provider: provider?.name || agent.name, phaseId, round, instruction: '等待应用/网页桥接' });
      return { pending, promise: Promise.resolve({ ok: false, status: 'bridge', text: '', error: 'bridge', afterByDir: beforeFpRes.byDir }) };
    }
    const pending = preCreatedPending || await store.appendRoomMessage({
      kind: 'agent', agentId: agent.id,
      text: runningPlaceholderText({ isHost, isDsh, provider, agent }),
      status: 'running', prompt, projectId: project?.id || '', phaseId, round,
    });
    // MARK:redline — 每个实际运行的回合独立采样，包含 fallback 和异常退出。
    const promise = (async () => {
      function snapshot() {
        try {
          return readRedlineBaseline();
        } catch (error) {
          ctx.logger?.warn?.('[redline] 基线读取失败：' + error.message);
          return null;
        }
      }
      const before = snapshot();
      let redlineSuffix = '';
      function checkRedlines() {
        const after = snapshot();
        if (!before || !after) return;
        const changed = after.filter((file, i) =>
          file.sha256 !== before[i].sha256 || file.size !== before[i].size);
        if (changed.length) {
          const warning = '⚠ 红线文件在本次回合被改动：' + changed.map(file => file.rel).join('、');
          redlineSuffix = '\n' + warning;
          ctx.logger?.warn?.('[redline] ' + warning);
        }
      }
      let checked = false;
      let final = { ok: false, status: 'failed', text: '', error: 'unknown' };
      let usedFallback = false;
      try {
        if (isDsh) {
          const dshTimeout = resolveTimeoutMs({ timeoutMs, fallback: 60000 });
          final = await askDshLead({ prompt, cwd: project?.path, timeoutMs: dshTimeout });
          // MARK:lead-stop-no-fallback — 若用户已点停止，不要再拉起 Codex fallback 子进程。
          if (!final.ok && codexProvider && !roomLock.stopRequested) {
            usedFallback = true;
            final = await runProvider({ provider: { ...codexProvider, name: agent.name || 'DSH lead', model: process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash' }, agent: { ...agent, name: agent.name || 'DSH lead' }, prompt, cwd: project?.path, timeoutMs: dshTimeout });
          }
        } else {
          const runProviderSpec = provider.kind === 'cli'
            ? { ...provider, model: (agent.model && agent.model !== 'inherit') ? agent.model : (provider.model || process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash') }
            : provider;
          final = await runProvider({ provider: runProviderSpec, agent, prompt, cwd: project?.path, timeoutMs });
        }
        // MARK:redline — 先对账，告警不参与提案和提及解析。
        checked = true;
        checkRedlines();
        const proposals = final.ok ? extractProposals(final.text) : [];
        // MARK:model-tag — 每轮把实际使用的模型写在消息开头，会议室里一眼能看出是谁在答、用的哪档
        const modelTag = final.model ? '【' + final.model + '】\n' : '';
        // MARK:mentions — 提取"想听谁补充"，单独存字段，不改正文
        const mentions = final.ok ? extractMentions(final.text) : [];
        // MARK:host-audit-wire — P0-1 宿主假跑审计：执行后比对工作区指纹，违约时在正文末尾追加警告并持久化 audit 字段。
        // 执行后一律真实重扫，拿到最新的 afterFingerprint 与 afterByDir（供串行链下一成员复用）。
        const afterFpRes = final.ok
          ? await workspaceFingerprintMultiDetailed(workDirs).catch(() => ({ fingerprint: '', byDir: null }))
          : { fingerprint: '', byDir: null };
        const afterFingerprint = afterFpRes.fingerprint;
        if (final.ok && afterFpRes.byDir) {
          final = { ...final, afterByDir: afterFpRes.byDir };
        }
        // MARK:audit-multi-base-wire — 审计的路径基准要含 agent 实际干活的目录，
        // 不能只看 project.path。provider.workdir（agy 写入位置）与 provider.addDirs 都算。
        const usedProvider = isDsh ? (provider || { id: 'dsh', kind: 'dsh', capabilities: { fsRead: true, fsWrite: true, shell: true } }) : provider;
        const extraBases = providerExtraDirs(usedProvider);
        // MARK:audit-isolation — 审计是「事后警告」，不该有让整轮失败的能力。原来这里是同步调用、
        // 无 try/catch：auditAgentReply 一旦抛错就冒泡到外层 catch，整轮被改写为 failed，
        // 而下面 completeRoomMessage 的正常回填根本不会执行 —— 审计失败连累内容丢失。
        // 现在隔离：审计自身失败只记日志并退化为无审计，回填照常。
        let audit = null;
        if (final.ok) {
          try {
            audit = auditAgentReply({
              text: final.text,
              provider: usedProvider,
              projectPath: project?.path || '',
              projectPaths: extraBases,
              beforeFingerprint,
              afterFingerprint,
              toolCalls: final.toolCalls,
            });
          } catch (e) {
            ctx.logger?.warn?.('[dsh-multiagent] auditAgentReply failed: %s', String(e?.message || e));
            audit = null;
          }
        }
        if (Array.isArray(final.toolCalls)) {
          ctx.logger?.info?.(
            '[dsh-multiagent] %s turns=%d toolCalls=%s',
            agent.id,
            Number(final.turns) || 0,
            JSON.stringify(final.toolCalls.map((c) => ({ tool: c.tool, ok: c.ok })))
          );
        }
        const auditSuffix = audit && audit.flags.length > 0 ? formatAuditWarning(audit) : '';
        // MARK:stdout-loop-status — P0-2 provider 层 runProvider 已内置 createStdoutLoopMonitor，此处透传 loop_broken 状态。
        const finalStatus = final.ok ? 'done' : (final.status === 'loop_broken' ? 'loop_broken' : 'failed');
        // MARK:write-coalesce-turn — 合并「写提案 + 更新消息状态」为单次原子 mutate（completeRoomMessage）；
        // 失败时由 store.mutate 整批回滚，绝不留下孤儿提案。
        const completed = await store.completeRoomMessage({
          id: pending.id,
          status: finalStatus,
          // MARK:redline — 会议室消息末行保留告警。
          text: modelTag + (final.text || final.error || '(empty)') + auditSuffix + redlineSuffix,
          mentions,
          proposalItems: proposals.map((item) => ({ ...item, projectId: project?.id, phaseId, createdBy: agent.id })),
          ...(audit && audit.flags.length > 0 ? { audit } : {}),
          ...(Array.isArray(final.toolCalls) ? { toolCalls: final.toolCalls } : {}),
          ...(Number.isFinite(final.turns) ? { turns: final.turns } : {}),
        });
        for (const errMsg of completed.proposalErrors || []) {
          ctx.logger?.warn?.('[dsh-multiagent] createProposal failed: %s', errMsg);
        }
        if (project) await store.appendProjectLog(project.id, 'room.agent', { agent: agent.name, provider: isDsh ? (usedFallback ? 'Codex fallback' : 'DSH API') : (provider?.name || agent.name), phaseId, round, status: finalStatus, proposals: completed.createdProposals.length, ...(Array.isArray(final.toolCalls) ? { toolCalls: final.toolCalls.length, turns: final.turns } : {}), ...(audit && audit.flags.length > 0 ? { auditFlags: audit.flags } : {}), summary: String(final.text || final.error || '').slice(0, 800) });
      } catch (error) {
        final = { ok: false, status: 'failed', text: '', error: String(error?.message || error) };
        // MARK:redline — provider 抛错也可能已修改文件，避免回填失败时重复采样。
        if (!checked) checkRedlines();
        try { await store.updateRoomMessage({ id: pending.id, status: 'failed', text: final.error + redlineSuffix }); } catch {}
      }
      // MARK:redline — 同步告警给直接消费 promise 的调用方。
      if (redlineSuffix) final = { ...final, text: (final.text || final.error || '') + redlineSuffix };
      return final;
    })();
    return { pending, promise };
  }


  // MARK:with-timeout-fix — 原来两个问题：① 默认兜底 60s，把 agy 自带的 300s 直接
  // 砍掉；② setTimeout 从不 clearTimeout，每次调用都留一个悬挂定时器（自动讨论多轮
  // 会越积越多）。现在兜底抬到 180s，并在 promise 落定后清掉定时器。
  function withTimeout(promise, ms) {
    const budget = Math.max(5000, resolveTimeoutMs({ timeoutMs: ms, fallback: 180000 }));
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, status: 'timeout', text: '', error: 'timeout after ' + budget + 'ms', timedOut: true }), budget);
    });
    return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
  }

  // MARK:summary-helper / MARK:lightweight-summary-check — 收敛串行与并行两处重复的自动阶段总结阈值判断，
  // 改为调用 store.shouldSummarizeRoom() 只读必要字段，避免全量 roomSnapshot() 的 structuredClone 开销。
  async function maybeSummarizeRoom({ projectId, phaseId, hadWork }) {
    if (!hadWork) return;
    try {
      const check = await store.shouldSummarizeRoom();
      if (check.should) {
        await store.summarizeRoom({ projectId, phaseId });
      }
    } catch (e) {
      ctx.logger?.warn?.('[dsh-multiagent] auto summarize failed: %s', e?.message || e);
    }
  }

  // MARK:semantic-recall-wire — 只在 room.semanticRecall === true 时调 store.recallMessages；
  // 关闭（含字段缺失的老房间）返回 undefined，buildRoomPrompt 收到的参数与改前完全相同。
  // 召回失败一律吞掉降级为不召回：这是锦上添花的上下文，不能因为它让一轮讨论起不来。
  // MARK:role-recall-query / MARK:project-scoped-recall — 新增可选第 4/5 参数 role、projectId，按工程隔离检索池。
  async function recallForRoom(roomCfg, userText, userMessageId, role, projectId = '') {
    if (roomCfg?.semanticRecall !== true) return undefined;
    try {
      return await store.recallMessages({
        query: buildRecallQuery(userText, role),
        limit: Number(roomCfg.recallTopK) || 5,
        minScore: Number.isFinite(Number(roomCfg.recallMinScore)) ? Number(roomCfg.recallMinScore) : 0.05,
        excludeIds: userMessageId ? [userMessageId] : [],
        projectId: String(projectId || ''),
        includeGlobal: Boolean(roomCfg?.includeGlobalHistory === true),
      });
    } catch (e) {
      ctx.logger?.warn?.('[dsh-multiagent] semantic recall failed: %s', e?.message || e);
      return undefined;
    }
  }

  async function orchestrateRoom({ runId, project, phase, phaseId, userText, userMessageId, memberIds, maxRounds, timeoutMs, releaseLock }) {
    let lastRound = 0;
    try {
      const rounds = Math.max(1, Math.min(3, Number(maxRounds) || 2));
      const handoffByAgent = new Map();
      const resultByAgent = new Map();
      await store.setRoomRun({ id: runId, status: 'running', round: 1, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
      for (let round = 1; round <= rounds; round++) {
        if (roomLock.stopRequested) break;
        lastRound = round;
        const snap = await store.roomSnapshot();
        const codexProvider = (snap.providers || []).find((p) => p.id === 'codex');
        // MARK:semantic-recall-wire — 按 role 缓存本轮召回结果（同 role 复用，不同 role 各自按领域后缀召回）。
        const recallByRole = new Map();
        // MARK:l3-shared-base — 并行/自动多轮在开关开启时仅构造一次共享底座与 Pinned 索引卡（O(N)->O(1)）。
        const pinnedCard = snap.room?.pinnedKbCardEnabled === true ? await readPinnedContext(project).catch(() => null) : null;
        const sharedBase = snap.room?.sharedContextBaseEnabled === true
          ? prepareSharedRoomBase({ project: project || null, phase: phase ? { name: phase.name, goal: phase.goal } : null, room: snap.room, history: snap.room.messages, userText, currentUserMsgId: userMessageId, round, totalRounds: rounds, pinnedCard })
          : null;
        const agentNameMap = new Map((snap.agents || []).map((a) => [a.id, a.name]));
        const started = [];
        for (const agentId of memberIds) {
          if (roomLock.stopRequested) break;
          const agent = snap.agents.find((a) => a.id === agentId);
          if (!agent) continue;
          // MARK:agent-admin-guard — 停用的成员不参与编排。之前只改了界面展示，
          // 后端照样把它排进去跑，与成员卡上「停用」的语义矛盾。
          if ((agent.adminStatus || 'active') !== 'active') continue;
          const provider = findProviderForAgent(snap.providers, agent);
          // MARK:room-host — 编排层按当前主持判定角色与 handoff 发起方，执行能力统一走 resolveProviderRunability。
          const isHost = isRoomHost(snap.room, agent.id);
          const runability = resolveProviderRunability(agent, provider, snap.providers);
          if (!runability.canRun) {
            continue;
          }
          if (round === 1 && !isHost) {
            try {
              const h = await store.createHandoff({ from: getRoomHostId(snap.room), to: agent.id, projectId: project?.id || '', phaseId, round, goal: userText, completion: '在会议室第 ' + round + '–' + rounds + ' 轮给出立场、回应其他人、留下证据', references: userMessageId ? [userMessageId] : [], writePolicy: { mode: 'read_only', paths: [] } });
              await store.updateHandoff({ id: h.id, status: 'accepted' });
              handoffByAgent.set(agent.id, h.id);
            } catch {}
          }
          // MARK:lead-recalled-wire — 主持也接入语义召回，固定用 'lead' 作为 role 命中 ROLE_RECALL_SUFFIX.lead。
          const roleKey = isHost ? 'lead' : (agent.role || provider?.role || '');
          if (!recallByRole.has(roleKey)) {
            recallByRole.set(roleKey, await recallForRoom(snap.room, userText, userMessageId, roleKey, project?.id || ''));
          }
          const recalled = recallByRole.get(roleKey);
          // MARK:prompt-prune-wire — P1-1 传入 currentUserMsgId，避免本轮用户消息在历史与 userText 中重复出现。
          const prompt = isHost
            ? buildLeadPrompt({ project: project || null, phase: phase ? { name: phase.name, goal: phase.goal } : null, room: snap.room, history: sharedBase ? null : snap.room.messages.map((m) => ({ ...m, agentName: agentNameMap.get(m.agentId) })), agentNameMap, userText, currentUserMsgId: userMessageId, round, totalRounds: rounds, recalled, sharedBase, pinnedCard })
            : buildRoomPrompt({ agent, provider, project: project || null, phase: phase ? { name: phase.name, goal: phase.goal } : null, room: snap.room, history: sharedBase ? null : snap.room.messages, userText, currentUserMsgId: userMessageId, round, totalRounds: rounds, recalled, sharedBase, pinnedCard });
          // MARK:timeout-align — 在这里一次性算定 own（显式传入优先，其次 provider 自带，
          // 最后 180s 兜底），内层 runProvider 收到的就是它；外层 withTimeout 再加 30s 兜底。
          // 之前 orchestrate 路由补了默认 300000 并透传，导致 provider.timeoutMs 被架空。
          const own = resolveTimeoutMs({ timeoutMs, provider, fallback: 180000 });
          const turn = await startAgentTurn({ agent, provider, codexProvider, project, phaseId, round, prompt, userText, timeoutMs: own, room: snap.room });
          started.push({ agent, provider, turn, own });
        }
        // MARK:timeout-align — 内外同源：base 就是上面传给 startAgentTurn 的 own。
        // 主持给双倍预算（DSH lead 有 fallback 两段，其他主持也要做收口协调）。
        const settled = await Promise.allSettled(started.map((x) => withTimeout(x.turn.promise, turnBudgetMs(x.agent, x.own, timeoutMs, snap.room))));
        const done = settled.filter((x) => x.status === 'fulfilled' && x.value?.ok).length;
        const failed = settled.length - done;
        for (let i = 0; i < started.length; i++) {
          const x = started[i];
          const r = settled[i];
          const val = r.status === 'fulfilled' ? r.value : { ok: false, error: String(r.reason || 'rejected') };
          resultByAgent.set(x.agent.id, val);
          // MARK:outer-timeout-reconcile — 若外层兜底超时先触发，把仍卡在 running 的消息收口为 failed。
          if (val?.timedOut && x.turn?.pending?.id) {
            await store.updateRoomMessage({ id: x.turn.pending.id, onlyIfStatus: 'running', status: 'failed', text: val.error || 'timeout' }).catch(() => {});
          }
        }
        await store.appendRoomMessage({ kind: 'system', text: '【自动讨论 · 第 ' + round + '/' + rounds + ' 轮】' + done + ' 个完成，' + failed + ' 个失败/超时。' + (round < rounds && !roomLock.stopRequested && done > 0 ? '进入下一轮。' : '进入收口。'), status: 'done', projectId: project?.id || '', phaseId, round });
        if (round < rounds && !roomLock.stopRequested && done > 0) {
          await store.setRoomRun({ id: runId, status: 'running', round, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
        }
        if (round === rounds || done === 0 || roomLock.stopRequested) break;
      }
      for (const [agentId, hid] of handoffByAgent) {
        const r = resultByAgent.get(agentId);
        try { await store.updateHandoff({ id: hid, status: r?.ok ? 'done' : 'blocked', evidence: r?.ok ? ['run:' + runId] : [], result: r?.text || r?.error || '' }); } catch {}
      }
      try { await store.summarizeRoom({ projectId: project?.id, phaseId }); } catch {}
      const finalStatus = roomLock.stopRequested ? 'stopped' : 'done';
      // MARK:orch-round-actual — 提前停止/全败时记录实际执行到的轮次，而不是强写 maxRounds。
      await store.setRoomRun({ id: runId, status: finalStatus, round: lastRound || 1, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId, endedAt: new Date().toISOString() });
    } catch (error) {
      await store.setRoomRun({ id: runId, status: 'failed', error: String(error?.message || error), endedAt: new Date().toISOString() }).catch(() => {});
    } finally {
      releaseLock?.();
    }
  }

  // MARK:send-exec-split — 将 /api/room/send 的串行/并行后台执行体拆为独立函数，与 orchestrateRoom 并列，
  // 统一通过 releaseLock（来自 roomLock.acquire().handoff()）在 finally 释放锁。
  function startSerialSend({ memberIds, room, buildAndStart, project, phase = null, phaseId, userText = '', currentUserMsgId = '', round = 1, totalRounds = 1, releaseLock }) {
    void (async () => {
      const serialStarted = [];
      // MARK:serial-fingerprint-reuse — 串行链指纹复用：把上一成员执行完的 afterByDir 直接作为下一成员的 before 基准，
      // 消除相邻成员对同一目录树的重复扫描。
      // 前提：仅在「串行链上相邻两个成员之间没有第三方/钩子改文件」时成立（上一成员刚收口、下一成员立刻启动）。
      // 若将来在成员之间加入钩子（如自动格式化/脚本）或外部写入，必须取消复用并改为每次重扫。
      // 并行模式（serial === false）严禁复用（多成员并发写入）。
      let prevAfterByDir = null;
      // MARK:serial-delta — Phase 2.2 串行增量 1 条：首轮取全尾后，后续每轮只取新增的 delta 消息（通常 1 条）并增量追加到底座。
      let serialMessages = null;
      let lastSeenId = '';
      let serialBase = null;
      let pinnedCard = null;
      try {
        for (let idx = 0; idx < memberIds.length; idx++) {
          const agentId = memberIds[idx];
          // MARK:serial-stop — 每轮开始前检查停止旗标，让 /stop 真的能中止串行
          if (roomLock.stopRequested) {
            ctx.logger?.info?.('[dsh-multiagent] serial 收到停止请求，停在 ' + agentId);
            break;
          }
          try {
            if (idx === 0 || !serialMessages) {
              serialMessages = await store.roomMessagesTail();
              if (room.room?.pinnedKbCardEnabled === true) {
                pinnedCard = await readPinnedContext(project).catch(() => null);
              }
              if (room.room?.sharedContextBaseEnabled === true) {
                serialBase = prepareSharedRoomBase({
                  project: project || null,
                  phase: phase ? { name: phase.name, goal: phase.goal } : null,
                  room: room.room,
                  history: serialMessages,
                  userText,
                  currentUserMsgId,
                  round,
                  totalRounds,
                  pinnedCard,
                });
              }
            } else {
              const delta = await store.roomMessagesDelta({ sinceId: lastSeenId });
              if (delta.mode === 'delta' && delta.messages.length > 0) {
                const seenIds = new Set(serialMessages.map((m) => m?.id).filter(Boolean));
                for (const dm of delta.messages) {
                  if (dm?.id && seenIds.has(dm.id)) {
                    const pos = serialMessages.findIndex((x) => x?.id === dm.id);
                    if (pos >= 0) serialMessages[pos] = dm;
                  } else {
                    if (dm?.id) seenIds.add(dm.id);
                    serialMessages.push(dm);
                  }
                }
                if (serialMessages.length > 60) serialMessages = serialMessages.slice(-60);
                if (serialBase) appendToSharedRoomBase(serialBase, delta.messages);
              } else if (delta.mode === 'full') {
                serialMessages = delta.messages;
                if (serialBase) {
                  serialBase = prepareSharedRoomBase({
                    project: project || null,
                    phase: phase ? { name: phase.name, goal: phase.goal } : null,
                    room: room.room,
                    history: serialMessages,
                    userText,
                    currentUserMsgId,
                    round,
                    totalRounds,
                    pinnedCard,
                  });
                }
              }
            }
            lastSeenId = serialMessages[serialMessages.length - 1]?.id || lastSeenId;
            const snap = { room: { ...room.room, messages: serialMessages }, agents: room.agents, providers: room.providers };
            const st = await buildAndStart(agentId, snap, { reuseBeforeByDir: prevAfterByDir, sharedBase: serialBase, pinnedCard });
            if (st) {
              serialStarted.push(st);
              // MARK:serial-timeout — 原来裸 await st.promise，一旦底层某个没有超时
              // 的调用挂住（dsh-lead 的 workspace.create 等），串行锁会一直卡死
              // 到进程重启。这里套一层 withTimeout 兜底。
              const resItem = await withTimeout(st.promise, turnBudgetMs(st.agent, st.own, 180000, snap.room)).catch(() => null);
              if (resItem?.timedOut && st.pending?.id) {
                await store.updateRoomMessage({ id: st.pending.id, onlyIfStatus: 'running', status: 'failed', text: resItem.error || 'timeout' }).catch(() => {});
              }
              prevAfterByDir = (resItem && !resItem.timedOut && resItem.afterByDir instanceof Map)
                ? resItem.afterByDir
                : null;
            }
          } catch (e) {
            prevAfterByDir = null;
            ctx.logger?.warn?.('[dsh-multiagent] serial item failed: %s', e?.message || e);
          }
        }
        if (!roomLock.stopRequested) {
          await maybeSummarizeRoom({ projectId: project?.id, phaseId, hadWork: serialStarted.length > 0 });
        }
      } catch (e) {
        ctx.logger?.warn?.('[dsh-multiagent] serial loop failed: %s', e?.message || e);
      } finally {
        // MARK:stop-no-pollute — /stop 不再在串行模式写 room.orch，只释放锁。
        releaseLock();
      }
    })();
  }

  // MARK:parallel-stage-split — 将并行讨论的「准备成员 → 启动 → 收敛 → 收尾」拆成四个阶段函数，不改变外部签名与锁语义。
  async function prepareParallelMembers({ memberIds, room, prepareMember, project, phase = null, phaseId, round, totalRounds = round, userText, currentUserMsgId = '' }) {
    const preparedBatch = [];
    // MARK:l3-shared-base — 并行 N 成员时只构造一次共享底座与按 role 复用的召回表，使 truncateHeadTail 从 O(N*M) 降至 O(M)。
    const pinnedCard = room?.room?.pinnedKbCardEnabled === true ? await readPinnedContext(project).catch(() => null) : null;
    const sharedBase = room?.room?.sharedContextBaseEnabled === true
      ? prepareSharedRoomBase({
          project: project || null,
          phase: phase ? { name: phase.name, goal: phase.goal } : null,
          room: room.room,
          history: room.room?.messages || [],
          userText,
          currentUserMsgId,
          round,
          totalRounds,
          pinnedCard,
        })
      : null;
    const recallByRole = sharedBase ? new Map() : null;
    for (const agentId of memberIds) {
      if (roomLock.stopRequested) break;
      try {
        const prep = await prepareMember(agentId, room, { sharedBase, recallByRole, pinnedCard });
        if (!prep) continue;
        const beforeFingerprint = await workspaceFingerprintMulti(collectWorkDirs(project, prep.provider)).catch(() => '');
        const loopCheck = turnLoopDetector.checkAndRecord({
          agentId: prep.agent.id,
          projectId: project?.id || '',
          phaseId: phaseId || '',
          userText: userText || prep.prompt,
          fingerprint: beforeFingerprint,
        });
        if (loopCheck.broken) {
          const loopErr = '编排层死循环熔断：120 秒内相同请求已连续触发 ' + loopCheck.count + ' 次且工作区无变化，已跳过本次执行。';
          preparedBatch.push({
            mode: 'loop_broken',
            prep,
            loopCheck,
            loopErr,
            msgSpec: { kind: 'agent', agentId: prep.agent.id, text: loopErr, status: 'loop_broken', projectId: project?.id || '', phaseId, round },
          });
        } else if (!prep.canAuto) {
          preparedBatch.push({
            mode: 'bridge',
            prep,
            msgSpec: { kind: 'agent', agentId: prep.agent.id, text: bridgePlaceholderText(prep.provider, prep.agent), status: 'pending', prompt: prep.prompt, projectId: project?.id || '', phaseId, round },
          });
        } else {
          preparedBatch.push({
            mode: 'run',
            prep,
            beforeFingerprint,
            msgSpec: { kind: 'agent', agentId: prep.agent.id, text: runningPlaceholderText(prep), status: 'running', prompt: prep.prompt, projectId: project?.id || '', phaseId, round },
          });
        }
      } catch (e) {
        ctx.logger?.warn?.('[dsh-multiagent] parallel item prep failed: %s', e?.message || e);
      }
    }
    return preparedBatch;
  }

  async function launchParallel({ preparedBatch, project, phaseId, round, userText }) {
    const replies = [];
    const startedList = [];
    if (!preparedBatch.length || roomLock.stopRequested) {
      return { startedList, replies };
    }
    const createdPlaceholders = await store.appendRoomMessages(preparedBatch.map((x) => x.msgSpec));
    for (let i = 0; i < preparedBatch.length; i++) {
      if (roomLock.stopRequested) break;
      const item = preparedBatch[i];
      const pending = createdPlaceholders[i];
      try {
        let st;
        if (item.mode === 'loop_broken') {
          if (project) await store.appendProjectLog(project.id, 'room.loop_broken', { agent: item.prep.agent.name, provider: item.prep.provider?.name || item.prep.agent.name, phaseId, round, count: item.loopCheck.count });
          st = { pending, promise: Promise.resolve({ ok: false, status: 'loop_broken', text: '', error: item.loopErr }), own: item.prep.own, provider: item.prep.provider, agent: item.prep.agent };
        } else if (item.mode === 'bridge') {
          if (project) await store.appendProjectLog(project.id, 'room.bridge', { agent: item.prep.agent.name, provider: item.prep.provider?.name || item.prep.agent.name, phaseId, round, instruction: '等待应用/网页桥接' });
          st = { pending, promise: Promise.resolve({ ok: false, status: 'bridge', text: '', error: 'bridge' }), own: item.prep.own, provider: item.prep.provider, agent: item.prep.agent };
        } else {
          st = await startAgentTurn({
            agent: item.prep.agent, provider: item.prep.provider, codexProvider: item.prep.codexProvider,
            project, phaseId, round, prompt: item.prep.prompt, userText, timeoutMs: item.prep.own, room: item.prep.activeRoom,
            preCreatedPending: pending, preBeforeFingerprint: item.beforeFingerprint, skipLoopCheck: true,
          });
          st.own = item.prep.own;
          st.provider = item.prep.provider;
          st.agent = item.prep.agent;
        }
        startedList.push(st);
        replies.push(st.pending);
      } catch (e) {
        ctx.logger?.warn?.('[dsh-multiagent] parallel item start failed: %s', e?.message || e);
      }
    }
    return { startedList, replies };
  }

  async function settleParallel({ startedList, room }) {
    const wrapped = startedList.map((x) =>
      withTimeout(x.promise, turnBudgetMs(x.agent, x.own, 180000, room.room))
        .then(async (val) => {
          if (val?.timedOut && x.pending?.id) {
            await store.updateRoomMessage({
              id: x.pending.id,
              onlyIfStatus: 'running',
              status: 'failed',
              text: '超时未完成' + (val.error ? '（' + val.error + '）' : ''),
            }).catch(() => {});
          }
          return val;
        })
    );
    await Promise.allSettled(wrapped);
  }

  async function finishParallel({ project, phaseId, releaseLock, shouldSummarize = true }) {
    try {
      if (shouldSummarize && !roomLock.stopRequested) {
        await maybeSummarizeRoom({ projectId: project?.id, phaseId, hadWork: true });
      }
    } finally {
      // MARK:stop-no-pollute — 并行同样不碰 room.orch，只释放锁。
      releaseLock?.();
    }
  }

  function startParallelSettle({ startedList, room, project, phaseId, releaseLock }) {
    void (async () => {
      let settledOk = false;
      try {
        await settleParallel({ startedList, room });
        settledOk = true;
      } catch (e) {
        ctx.logger?.warn?.('[dsh-multiagent] parallel batch failed: %s', e?.message || e);
      } finally {
        await finishParallel({ project, phaseId, releaseLock, shouldSummarize: settledOk });
      }
    })();
  }

  ctx.inject(['webServer'], (webCtx) => {
    // MARK:dsh-web-url — 从 webServer 上下文里取真实监听端口，注入给 lead，
    // 避免写死 3080（GUI 端口每次重启都变）导致 "fetch failed"。
    try {
      const ws = webCtx.webServer;
      const port = ws?.port
        ?? ws?.server?.address?.()?.port
        ?? ws?.address?.()?.port
        ?? ws?.config?.port
        ?? ws?.options?.port;
      if (port) setDshWebUrl('http://127.0.0.1:' + port);
    } catch (e) {
      ctx.logger?.warn?.('[dsh-multiagent] web url probe failed: %s', e?.message || e);
    }
    // MARK:routes-table — 将 19 条无锁/标准 POST 路由收敛为数组表；/api/room/orchestrate 与 /api/room/send 需管理请求级 reqLock，保留内联。
    const POST_ROUTES = [
      ['/api/project', async (body, res) => json(res, 200, { ok: true, project: await store.upsertProject(body) })],
      ['/api/phase', async (body, res) => json(res, 200, { ok: true, phase: await store.upsertPhase(body) })],
      ['/api/agent', async (body, res) => json(res, 200, { ok: true, agent: await store.upsertAgent(body) })],
      ['/api/task', async (body, res) => json(res, 200, { ok: true, task: await store.createTask(body) })],
      ['/api/task/update', async (body, res) => json(res, 200, { ok: true, task: await store.updateTask(body) })],
      ['/api/task/dispatch', async (body, res) => {
        // MARK:risk-discipline-explicit — 方案 B：工程纪律靠 AGENTS.md 与注入提示词的 RISK_PROTOCOL 约束，
        // 接口不再做形式化的 riskAccepted 布尔校验（调用方无需传，传了亦忽略）。
        const dispatched = await store.dispatchTask(body);
        // MARK:route-shadow — 单点攻坚入口仅做 Shadow 路由计算与追加日志，不改动 dispatched / execution。
        const taskText = [dispatched.task?.title, dispatched.task?.brief, dispatched.task?.acceptance].filter(Boolean).join('\n');
        const hasManualAgent = Boolean(body.agentId || (Array.isArray(body.agentIds) && body.agentIds.length));
        const roomSnap = await store.roomSnapshot().catch(() => null);
        await recordRouteShadow({ logger: ctx.logger,
          entry: 'task.dispatch',
          projectId: dispatched.project?.id || '',
          text: taskText,
          routeCtx: { project: dispatched.project || null, autoMemberIds: roomSnap?.room?.autoMemberIds },
          actual: hasManualAgent ? 'manual' : [dispatched.agent.id],
        });
        const execution = taskExecutor.enqueue(dispatched, { timeoutMs: body.timeoutMs });
        return json(res, 200, { ok: true, ...dispatched, execution });
      }],
      ['/api/run/finish', async (body, res) => json(res, 200, { ok: true, run: await store.finishRun(body) })],
      ['/api/room', async (body, res) => json(res, 200, { ok: true, room: await store.updateRoomSettings(body) })],
      ['/api/room/members', async (body, res) => json(res, 200, { ok: true, room: await store.setRoomMembers(body) })],
      // MARK:room-host — 切换房间主持人并环形轮转 memberAgentIds。
      ['/api/room/host', async (body, res) => json(res, 200, { ok: true, room: await store.setRoomHost(body) })],
      ['/api/room/reply', async (body, res) => {
        // MARK:room-reply-shared — 先校验、回填成功后才建提案；与 MCP 工具共用同一流程。
        const { message, proposals } = await handleRoomReply({ store, body, logger: ctx.logger });
        return json(res, 200, { ok: true, message, proposals: proposals.length });
      }],
      ['/api/provider/open', async (body, res) => {
        const room = await store.roomSnapshot();
        const provider = (room.providers || []).find((p) => p.id === body.providerId);
        if (!provider) return json(res, 404, { ok: false, error: 'provider not found' });
        try {
          // MARK:open-spawn-safe — detached spawn 必须挂 error listener（避免 ENOENT 炸进程）；
          // 网页 URL 校验协议且拒绝 cmd 元字符，防止 shell 注入。
          let child = null;
          if (provider.kind === 'app' && provider.appPath) {
            child = spawn(provider.appPath, [], { detached: true, stdio: 'ignore', windowsHide: false });
          } else if (provider.kind === 'web' && provider.url) {
            const parsed = new URL(String(provider.url));
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
              return json(res, 400, { ok: false, error: 'invalid provider url protocol' });
            }
            const safeUrl = parsed.toString();
            if (/[&|<>^"\r\n]/.test(safeUrl)) {
              return json(res, 400, { ok: false, error: 'unsafe characters in provider url' });
            }
            child = spawn('cmd.exe', ['/c', 'start', '', safeUrl], { detached: true, stdio: 'ignore', windowsHide: true });
          } else {
            return json(res, 400, { ok: false, error: 'provider has no app/web entry' });
          }
          child.on('error', (err) => { ctx.logger?.warn?.('[dsh-multiagent] provider open failed: %s', err?.message || err); });
          child.unref();
          return json(res, 200, { ok: true, opened: provider.name });
        } catch (error) {
          return json(res, 500, { ok: false, error: String(error?.message || error) });
        }
      }],
      ['/api/handoff', async (body, res) => json(res, 200, { ok: true, handoff: await store.createHandoff(body) })],
      ['/api/handoff/update', async (body, res) => json(res, 200, { ok: true, handoff: await store.updateHandoff(body) })],
      ['/api/proposal', async (body, res) => json(res, 200, { ok: true, proposal: await store.createProposal(body) })],
      ['/api/proposal/decide', async (body, res) => json(res, 200, { ok: true, proposal: await store.decideProposal(body) })],
      ['/api/room/summary', async (body, res) => json(res, 200, { ok: true, summary: await store.summarizeRoom(body) })],
      // MARK:room-archive-route — 手动触发消息归档（默认不调用，原行为不变）。
      ['/api/room/archive', async (body, res) => {
        const archived = await store.archiveOldMessages({
          keepDays: body.keepDays,
          keepCount: body.keepCount,
        });
        return json(res, 200, { ok: true, archived: archived.archived, freedBytes: archived.freedBytes, files: archived.files, compressed: archived.compressed });
      }],
      ['/api/room/orchestrate/stop', async (_body, res) => {
        // MARK:stop-no-pollute — 只有 orchestrate 模式写 room.orch=stopping（带 id、在 kill 之前）；
        // 串行/并行不碰 room.orch。直接把 roomLock 传给 stopRoomRun，响应结构不变。
        const r = await stopRoomRun({ lock: roomLock, store, killAll: () => killAllActive() + (abortActiveDshLead() ? 1 : 0) });
        return json(res, r.code, r.body);
      }],
    ];

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      // MARK:route-auth-anonymous — DSH 升级后 WebRoute 默认 auth='required'，
      // 导致 loopback 的 pwsh/脚本请求也 401。本插件路由只服务本机（isTrustedRequest 已限制 Host 必须 loopback），
      // 显式声明 anonymous；403 栅栏仍在，不放开公网。
      auth: 'anonymous',
      handler: async (req, res) => {
        // MARK:lock-scope — 本请求占到的锁句柄（来自 roomLock.acquire）。移交给后台任务（handoff）后
        // reqLock.release() 变成空操作，因而其他路由或响应后异常绝不会误释后台正在跑的锁。
        let reqLock = null;
        try {
          const url = new URL(req.url || '/', 'http://dsh.internal');
          const path = url.pathname.slice(PREFIX.length) || '/';
          if (req.method === 'GET' && (path === '/api/state' || path === '/state')) {
            // MARK:state-live-provider — 前端唯一的读取入口就是这里（ui-client 只调 /api/state，
            // 从不调 /api/room），所以 provider 的实时状态必须在这里算：否则面板拿到的永远是
            // state.json 建库时的旧 status，qwen/glm/kimi 即便密钥就绪也一直显示未配置。
            const snap = await store.summary();
            // MARK:state-provider-tool-model — /api/state 透出每个 provider 的 toolModel 字段（优先环境变量覆盖，默认空），不改现有字段。
            snap.providers = (snap.providers || []).map((pv) => ({
              ...pv,
              status: providerStatus(pv),
              toolModel: (pv.toolModelEnv && process.env[pv.toolModelEnv]) || pv.toolModel || '',
            }));
            // MARK:room-attention-api / MARK:poll-smart-lifecycle — 在 /api/state 透出 state.room.attention 计数
            // 以及 room.lockMode（供前端按需轮询识别串行间隙，不改动任何现有字段名与类型）。
            const att = await store.roomAttention();
            const attention = {
              needsYouCount: att.needsYou.length,
              workingCount: att.working.length,
              doneCount: att.done,
            };
            snap.room = { attention, lockMode: roomLock.mode };
            if (snap.rooms && snap.rooms[0]) snap.rooms[0].attention = attention;
            return json(res, 200, { ok: true, state: snap });
          }
          if (req.method === 'GET' && path === '/api/health') {
            return json(res, 200, { ok: true, name, version: VERSION });
          }
          if (req.method === 'GET' && path === '/api/room') {
            // MARK:live-provider-status — roomSnapshot returns the persisted providers array
            // whose `status` is only the value written when the state file was created, and
            // ensureExtras never refreshes it. Recompute per request so the panel reflects the
            // real environment (qwen / glm / kimi -> ready once their keys are visible).
            const liveSnap = await store.roomSnapshot();
            liveSnap.providers = (liveSnap.providers || []).map((p) => ({ ...p, status: providerStatus(p) }));
            return json(res, 200, { ok: true, ...liveSnap });
          }
          if (req.method === 'GET' && (path === '/api/phases' || path === '/api/proposals' || path === '/api/summaries')) {
            const state = await store.summary();
            return json(res, 200, { ok: true, phases: state.phases || [], proposals: state.proposals || [], summaries: state.summaries || [], handoffs: state.handoffs || [] });
          }
          if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
          const body = await readBody(req);
          const postHit = POST_ROUTES.find(([p]) => p === path);
          if (postHit) return await postHit[1](body, res);
          if (path === '/api/room/orchestrate') {
            // MARK:risk-discipline-explicit — 工程纪律靠 AGENTS.md 与 RISK_PROTOCOL 约束，接口不做 riskAccepted 校验。
            const userText = String(body.text || '').trim();
            if (!userText) return json(res, 400, { ok: false, error: 'text is required' });
            if (roomLock.isBusy()) {
              if (roomLock.mode === 'serial') return json(res, 409, { ok: false, error: '串行讨论正在运行，等它结束或先点停止' });
              const errMsg = roomLock.mode === 'parallel' ? '并行讨论正在运行，等它结束或先点停止' : '已有自动讨论在运行';
              return json(res, 409, { ok: false, error: errMsg, runId: roomLock.id });
            }
            // MARK:orch-lock-race — 同步校验后、首个 await 前立刻占锁；异常时由 handler catch 释放。
            const runId = 'orch_' + Math.random().toString(16).slice(2, 10);
            reqLock = roomLock.acquire('orchestrate', runId);
            // MARK:snapshot-dedup — roomSnapshot 已含 projects/phases，不再重复调 store.summary()。
            const room = await store.roomSnapshot();
            const project = body.projectId ? (room.projects || []).find((p) => p.id === body.projectId) : null;
            const phase = body.phaseId ? (room.phases || []).find((p) => p.id === body.phaseId) : null;
            const phaseId = phase?.id || '';
            const maxRounds = Math.max(1, Math.min(3, Number(body.autoRounds || body.rounds) || 2));
            let memberIds = Array.isArray(body.agentIds) && body.agentIds.length ? body.agentIds : (room.room.autoMemberIds || room.room.memberAgentIds);
            memberIds = [...new Set(memberIds)];
            const userMessage = await store.appendRoomMessage({ kind: 'user', text: userText, status: 'done', projectId: project?.id || '', phaseId, round: 1 });
            // MARK:route-shadow — 补齐 /api/room/orchestrate 入口的 Shadow 采集（仅观测不改变派发）。
            const hasManualOrchIds = Array.isArray(body.agentIds) && body.agentIds.length > 0;
            await recordRouteShadow({
              logger: ctx.logger,
              entry: 'room.orchestrate',
              projectId: project?.id || '',
              text: userText,
              routeCtx: { project: project || null, autoMemberIds: room.room.autoMemberIds },
              actual: hasManualOrchIds ? 'manual' : memberIds,
            });
            if (project) await store.appendProjectLog(project.id, 'room.orchestrate.start', { summary: userText.slice(0, 800), phaseId, maxRounds, agents: memberIds });
            const run = await store.setRoomRun({ id: runId, status: 'running', round: 1, maxRounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
            // 移交锁持有权给后台 orchestrateRoom，随后 reqLock.release() 变空操作
            const releaseLock = reqLock.handoff();
            orchestrateRoom({ runId, project, phase, phaseId, userText, userMessageId: userMessage.id, memberIds, maxRounds, timeoutMs: Number(body.timeoutMs) || 0, releaseLock }).catch(() => {});
            return json(res, 202, { ok: true, run, userMessage });
          }
          if (path === '/api/room/send' || path === '/api/room/discuss') {
            // MARK:send-lock-early — 重入检查必须在一切写入之前，统一通过 roomLock 互斥。
            if (roomLock.isBusy()) {
              if (roomLock.mode === 'serial') return json(res, 409, { ok: false, error: '上一轮串行讨论还在跑，等它结束或先点停止' });
              const errMsg = roomLock.mode === 'parallel' ? '并行讨论正在运行，等它结束或先点停止' : '自动讨论正在运行，等它结束或先点停止';
              return json(res, 409, { ok: false, error: errMsg, runId: roomLock.id });
            }
            // MARK:risk-discipline-explicit — 工程纪律靠 AGENTS.md 与 RISK_PROTOCOL 约束，接口不做 riskAccepted 校验。
            const userText = String(body.text || '').trim();
            if (!userText) return json(res, 400, { ok: false, error: 'text is required' });
            // MARK:serial-lock-race / parallel-lock-acquire — 首个 await 前同步占锁，模式显式区分 serial / parallel。
            const serial = body.serial !== false;
            reqLock = serial
              ? roomLock.acquire('serial', null)
              : roomLock.acquire('parallel', 'parallel:' + Date.now());
            const room = await store.roomSnapshot();
            const project = body.projectId ? (room.projects || []).find((p) => p.id === body.projectId) : null;
            const phase = body.phaseId ? (room.phases || []).find((p) => p.id === body.phaseId) : null;
            const phaseId = phase?.id || '';
            const round = Math.max(1, Number(body.round) || 1);
            const totalRounds = Math.max(round, Number(body.totalRounds) || round);
            const userMessage = await store.appendRoomMessage({ kind: 'user', text: userText, status: 'done', projectId: project?.id || '', phaseId, round });
            if (project) await store.appendProjectLog(project.id, 'room.user', { summary: userText.slice(0, 800), phaseId, round });
            const bridgeEnabled = body.bridgeEnabled === true || (body.bridgeEnabled !== false && room.room.bridgeEnabled === true);
            const hasManualAgentIds = Array.isArray(body.agentIds) && body.agentIds.length > 0;
            let memberIds = hasManualAgentIds ? body.agentIds : (room.room.autoMemberIds || room.room.memberAgentIds);
            // MARK:send-members-dedup — 与 /orchestrate 对齐，去重 memberIds 防止重复召集同一成员。
            memberIds = [...new Set(memberIds)];
            // MARK:bridge-filter-fix — 原来这里按硬编码名单排除 ['agt_gemini','agt_antigravity','agt_muse']，
            // 但 antigravity 早已从 app 改成 cli（走 agy.exe，能自动执行），被这条旧规则一起误杀：
            // 关掉"扩展成员"后点召集，antigravity 根本不会启动。现在按 provider.kind 判断，
            // 只排除真正的桥接类（app/web），cli/api/dsh 一律放行。
            if (!bridgeEnabled) {
              const provs = room.providers || [];
              memberIds = memberIds.filter((id) => {
                const ag = room.agents.find((a) => a.id === id);
                if (!ag) return true;
                const { kind } = resolveProviderRunability(ag, null, provs);
                return kind !== 'app' && kind !== 'web';
              });
            }
            // MARK:route-shadow — 圆桌发送入口仅做 Shadow 路由计算与追加日志，绝不改写 memberIds 或响应体。
            await recordRouteShadow({ logger: ctx.logger,
              entry: 'room.send',
              projectId: project?.id || '',
              text: userText,
              routeCtx: { project: project || null, autoMemberIds: room.room.autoMemberIds },
              actual: hasManualAgentIds ? 'manual' : memberIds,
            });
            // MARK:serial-round — 串行模式：每启动下一个之前重新取尾部消息，后来者能看见前面刚完成的结论。
            // HTTP 立即返回，串行在后台跑，前端轮询房间即可。
            async function prepareMember(agentId, snap, sharedOpts = {}) {
              const agentsList = snap.agents || room.agents;
              const provs = snap.providers || room.providers;
              const agent = agentsList.find((a) => a.id === agentId);
              if (!agent) return null;
              // MARK:agent-admin-guard — 停用的成员不参与串行/并行讨论，直接跳过。
              if ((agent.adminStatus || 'active') !== 'active') return null;
              const provider = findProviderForAgent(provs, agent);
              const codexProvider = (provs || []).find((p) => p.id === 'codex');
              const activeRoom = snap.room || room.room;
              // MARK:room-host — 串行/并行发送按当前房间主持人判定 prompt 与召回策略。
              const isHost = isRoomHost(activeRoom, agent.id);
              const runability = resolveProviderRunability(agent, provider, provs);
              const { isDsh, status, canRun: canAuto } = runability;
              const hist = (snap.room && snap.room.messages) || room.room.messages;
              const sharedBase = sharedOpts?.sharedBase || null;
              const pinnedCard = sharedOpts?.pinnedCard || sharedBase?.pinnedCard || null;
              const roleKey = isHost ? 'lead' : (agent.role || provider?.role || '');
              // MARK:semantic-recall-wire — 串行模式下每个 agent 前都会重算，后来者能召回前面刚完成的结论；按 role 拼后缀实现分工召回。
              // MARK:lead-recalled-wire — 主持同样走语义召回，固定用 'lead' 作为 role 命中 ROLE_RECALL_SUFFIX.lead。
              let recalled;
              if (sharedOpts?.recallByRole) {
                if (!sharedOpts.recallByRole.has(roleKey)) {
                  sharedOpts.recallByRole.set(roleKey, await recallForRoom(activeRoom, userText, userMessage.id, roleKey, project?.id || ''));
                }
                recalled = sharedOpts.recallByRole.get(roleKey);
              } else {
                recalled = await recallForRoom(activeRoom, userText, userMessage.id, roleKey, project?.id || '');
              }
              const agentNameMap = isHost ? new Map(agentsList.map((a) => [a.id, a.name])) : null;
              // MARK:prompt-prune-wire — P1-1 传入 currentUserMsgId，避免本轮用户消息在历史与 userText 中重复出现。
              const prompt = isHost
                ? buildLeadPrompt({
                    project: project || null,
                    phase: phase ? { name: phase.name, goal: phase.goal } : null,
                    room: activeRoom,
                    history: sharedBase ? null : hist.map((m) => ({ ...m, agentName: agentNameMap.get(m.agentId) })),
                    agentNameMap,
                    userText,
                    currentUserMsgId: userMessage.id,
                    round, totalRounds,
                    recalled,
                    sharedBase,
                    pinnedCard,
                  })
                : buildRoomPrompt({
                    agent, provider,
                    project: project || null,
                    phase: phase ? { name: phase.name, goal: phase.goal } : null,
                    room: activeRoom,
                    history: sharedBase ? null : hist,
                    userText,
                    currentUserMsgId: userMessage.id,
                    round, totalRounds,
                    recalled,
                    sharedBase,
                    pinnedCard,
                  });
              // MARK:serial-own — startAgentTurn 只返回 { pending, promise }，原来 serial 里
              // 想读 st.provider.timeoutMs 永远拿到 undefined，own 就恒为 180s，agy 的 300s
              // 又被打回去。这里把算好的 own 和 agent/provider 一起挂到返回值上。
              const own = resolveTimeoutMs({ timeoutMs: body.timeoutMs, provider, fallback: 180000 });
              return { agent, provider, codexProvider, activeRoom, isHost, isDsh, status, canAuto, prompt, own };
            }

            async function buildAndStart(agentId, snap, extraOpts = {}) {
              const { sharedBase = null, pinnedCard = null, ...turnOpts } = extraOpts || {};
              const prep = await prepareMember(agentId, snap, { sharedBase, pinnedCard });
              if (!prep) return null;
              const started = await startAgentTurn({
                agent: prep.agent, provider: prep.provider, codexProvider: prep.codexProvider,
                project, phaseId, round, prompt: prep.prompt, userText, timeoutMs: prep.own, room: prep.activeRoom,
                ...turnOpts,
              });
              started.own = prep.own;
              started.provider = prep.provider;
              started.agent = prep.agent;
              return started;
            }

            if (serial) {
              // MARK:serial-lock-handoff — 启动后台任务前移交锁持有权给 startSerialSend 的 finally。
              const releaseLock = reqLock.handoff();
              startSerialSend({ memberIds, room, buildAndStart, project, phase, phaseId, userText, currentUserMsgId: userMessage.id, round, totalRounds, releaseLock });
              return json(res, 200, { ok: true, userMessage, replies: [], serial: true, note: '串行模式：后台逐个执行，跑完会自动生成阶段总结' });
            }
            // MARK:parallel-lock-and-timeout / MARK:write-coalesce-batch — 并行分支全程持有 roomLock('parallel')，
            // 先完成全部成员的 prompt/指纹/死循环预检，再通过 store.appendRoomMessages 一次性落盘 N 条占位消息，
            // 避免开场 N 次全量写 state.json。并行模式多成员并发写入，严禁复用彼此指纹。
            const preparedBatch = await prepareParallelMembers({ memberIds, room, prepareMember, project, phase, phaseId, round, totalRounds, userText, currentUserMsgId: userMessage.id });
            const { startedList, replies } = await launchParallel({ preparedBatch, project, phaseId, round, userText });
            // MARK:summary-after-done — 阶段总结必须等本轮全员 settle 之后再生成。
            if (startedList.length) {
              const releaseLock = reqLock.handoff();
              startParallelSettle({ startedList, room, project, phaseId, releaseLock });
            } else {
              reqLock.release();
            }
            return json(res, 200, { ok: true, userMessage, replies, autoSummary: null });
          }
          return json(res, 404, { ok: false, error: 'not found' });
        } catch (error) {
          // MARK:lock-scope — 只释放本请求自己尚未移交的锁（handoff 后为 no-op）。
          reqLock?.release();
          return json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      },
    }), 'dsh-multiagent: routes');
  });

  if (!defineTool) {
    ctx.logger?.warn?.('[dsh-multiagent] @deepseek-ai/dsh-tools not resolved; board tools disabled, UI still available');
    return;
  }

  const register = (def) => { try { ctx.tools.register(defineTool(def)); } catch (error) { ctx.logger?.warn?.('[dsh-multiagent] tool register failed: %s', error?.message || error); } };

  register({
    name: 'multiagent_board',
    description: '读取多工程协同看板：项目、Agent、任务、运行记录。只读，不修改人格/记忆。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute() { return JSON.stringify(await store.summary(), null, 2); },
  });


  register({
    name: 'multiagent_preflight',
    description: '返回工程先行协议、项目专属日志路径与风险六项；任何工程开工前先调用。',
    parameters: { projectId: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      const s = await store.summary();
      const p = args.projectId ? s.projects.find((x) => x.id === args.projectId) : s.projects[0];
      if (!p) return JSON.stringify({ ok: false, error: 'no project' }, null, 2);
      return JSON.stringify({ ok: true, project: { id: p.id, name: p.name, logPath: p.logPath }, protocol: riskPreamble(p) }, null, 2);
    },
  });


  register({
    name: 'multiagent_phase',
    description: '列出或创建项目阶段；会议室讨论按阶段收敛。',
    parameters: {
      action: { type: 'string', description: 'list 或 upsert', required: true },
      id: { type: 'string' }, projectId: { type: 'string' }, name: { type: 'string' }, goal: { type: 'string' }, status: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.action === 'list') return JSON.stringify((await store.summary()).phases, null, 2);
      return JSON.stringify(await store.upsertPhase(args), null, 2);
    },
  });

  register({
    name: 'multiagent_summary',
    description: '生成会议室阶段总结（确定性摘要，含待确认提案和最近立场）。',
    parameters: { projectId: { type: 'string' }, phaseId: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) { return JSON.stringify(await store.summarizeRoom(args), null, 2); },
  });

  register({
    name: 'multiagent_handoff',
    description: '读取/创建/更新会议室 typed handoff。handoff 必须有 from、to、goal、completion；可带 references 与 writePolicy。',
    parameters: {
      action: { type: 'string', description: 'list / create / update', required: true },
      id: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      projectId: { type: 'string' }, phaseId: { type: 'string' }, round: { type: 'number' },
      goal: { type: 'string' }, completion: { type: 'string' },
      references: { type: 'array', items: { type: 'string' } },
      writePolicy: { type: 'object' },
      status: { type: 'string' }, result: { type: 'string' },
      evidence: { type: 'array', items: { type: 'string' } },
      deadline: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.action === 'list') {
        const state = await store.summary();
        return JSON.stringify((state.handoffs || []).filter((h) => !args.projectId || h.projectId === args.projectId), null, 2);
      }
      if (args.action === 'create') return JSON.stringify(await store.createHandoff(args), null, 2);
      if (args.action === 'update') return JSON.stringify(await store.updateHandoff(args), null, 2);
      throw new Error('action must be list/create/update');
    },
  });

  register({
    name: 'multiagent_proposals',
    description: '读取待人工确认提案。提案由会议室 Agent 产出，只有用户批准后才可应用自我升级。',
    parameters: { status: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      const state = await store.summary();
      const list = (state.proposals || []).filter((p) => !args.status || p.status === args.status);
      return JSON.stringify(list, null, 2);
    },
  });

  register({
    name: 'multiagent_project',
    description: '新增或更新一个协同项目（路径边界）。仅写看板元数据，不写项目文件。',
    parameters: {
      action: { type: 'string', description: 'list 或 upsert', required: true },
      name: { type: 'string' }, path: { type: 'string' }, description: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.action === 'list') return JSON.stringify((await store.summary()).projects, null, 2);
      return JSON.stringify(await store.upsertProject(args), null, 2);
    },
  });

  register({
    name: 'multiagent_agent',
    description: '新增或更新一个协同 Agent（角色，不是人格）。可分配项目与并发上限。',
    parameters: {
      action: { type: 'string', description: 'list 或 upsert', required: true },
      name: { type: 'string' }, role: { type: 'string' }, description: { type: 'string' },
      model: { type: 'string' }, projectIds: { type: 'array', items: { type: 'string' } }, maxParallel: { type: 'number' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.action === 'list') return JSON.stringify((await store.summary()).agents, null, 2);
      return JSON.stringify(await store.upsertAgent(args), null, 2);
    },
  });

  register({
    name: 'multiagent_task',
    description: '创建或更新协同任务：项目、标题、背景、验收、优先级、状态。',
    parameters: {
      action: { type: 'string', description: 'list / create / update', required: true },
      id: { type: 'string' }, projectId: { type: 'string' }, title: { type: 'string' },
      brief: { type: 'string' }, acceptance: { type: 'string' }, priority: { type: 'string' },
      status: { type: 'string' }, agentId: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.action === 'list') return JSON.stringify((await store.summary()).tasks, null, 2);
      if (args.action === 'update') return JSON.stringify(await store.updateTask(args), null, 2);
      return JSON.stringify(await store.createTask(args), null, 2);
    },
  });

  register({
    name: 'multiagent_dispatch',
    description: '把任务派发给一个 Agent 并在后台通过执行器自动运行，同时记录 run。工程纪律靠 AGENTS.md 与 RISK_PROTOCOL 约束，接口不做 riskAccepted 校验。',
    parameters: {
      taskId: { type: 'string', required: true }, agentId: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      const dispatched = await store.dispatchTask(args);
      // MARK:route-shadow — 补齐 MCP multiagent_dispatch 入口的 Shadow 采集（仅观测不改变派发）。
      const taskText = [dispatched.task?.title, dispatched.task?.brief, dispatched.task?.acceptance].filter(Boolean).join('\n');
      const roomSnap = await store.roomSnapshot().catch(() => null);
      await recordRouteShadow({
        logger: ctx.logger,
        entry: 'multiagent_dispatch',
        projectId: dispatched.project?.id || '',
        text: taskText,
        routeCtx: { project: dispatched.project || null, autoMemberIds: roomSnap?.room?.autoMemberIds },
        actual: args.agentId ? 'manual' : [dispatched.agent.id],
      });
      const execution = taskExecutor.enqueue(dispatched, { timeoutMs: args.timeoutMs });
      return JSON.stringify({ ...dispatched, execution }, null, 2);
    },
  });

  register({
    name: 'multiagent_run_finish',
    description: '结束一条 run，写回结果并推进任务状态（done→review，failed→blocked）。',
    parameters: {
      id: { type: 'string', required: true }, status: { type: 'string', description: 'done / failed / cancelled', required: true }, result: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) { return JSON.stringify(await store.finishRun(args), null, 2); },
  });

  register({
    name: 'multiagent_room',
    description: '读取作战会议室：成员、最近消息、各 Agent 的接入状态（Codex 自动，Gemini/Antigravity/Muse 走应用桥接）。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute() { return JSON.stringify(await store.roomSnapshot(), null, 2); },
  });

  register({
    name: 'multiagent_room_reply',
    description: '把某个应用/网页 Agent 的回复回填到作战会议室。用于 Gemini / Antigravity / Muse 的人工桥接。',
    parameters: {
      agentId: { type: 'string', required: true }, text: { type: 'string', required: true }, projectId: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      // MARK:room-reply-shared — 与 HTTP /api/room/reply 同一流程：同样提取 proposals / mentions。返回结构不变（消息本体）。
      const { message } = await handleRoomReply({ store, body: args, logger: ctx.logger });
      return JSON.stringify(message, null, 2);
    },
  });
}

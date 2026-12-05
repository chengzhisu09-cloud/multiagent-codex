import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createStore, riskPreamble, isRoomHost, getRoomHostId } from './store.js';
import { buildRoomPrompt, buildLeadPrompt, buildRecallQuery, providerStatus, runProvider, extractMentions, killAllActive, auditAgentReply, formatAuditWarning, workspaceFingerprint, createTurnLoopDetector, workspaceFingerprintMulti } from './providers.js';
import { askDshLead, setDshWebUrl, abortActiveDshLead } from './dsh-lead.js';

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


function extractProposals(text) {
  const out = [];
  const re = /\[\[PROPOSAL\]\]([\s\S]*?)\[\[\/PROPOSAL\]\]/g;
  let match;
  while ((match = re.exec(String(text || '')))) {
    try {
      const value = JSON.parse(match[1].trim());
      if (value && value.title) out.push(value);
    } catch {}
  }
  return out;
}

// MARK:reply-atomic — 委托给 store.replyRoomMessage 单次原子 mutate，消除快照+更新的 TOCTOU 竞态。
async function replyToAgent({ agentId, text, status = 'done', projectId = '', phaseId = '', round = 0, proposals = [], mentions = [] }) {
  return store.replyRoomMessage({ agentId, text, status, projectId, phaseId, round, proposals, mentions });
}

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

// MARK:room-host — 主持超时翻倍改为按当前房间主持人判定，不再硬编码 agt_lead。
function turnBudgetMs(agent, own, fallback = 180000, room = null) {
  const base = Number(own) || Number(fallback) || 180000;
  return (isRoomHost(room, agent?.id) ? base * 2 : base) + 30000;
}

// MARK:store-module-scope — store 原来声明在 apply(ctx) 内部，而 replyToAgent
// 在模块顶层。顶层函数拿不到 apply 的局部变量，调用 /api/room/reply 必抛
// ReferenceError: store is not defined（不是 TDZ，是根本不在作用域）。
// 提到模块作用域后，顶层函数与 apply 内部共用同一个实例。
const store = createStore();

export function apply(ctx) {
  let defineTool = null;
  let stopRequested = false;
  // MARK:serial-lock-and-summary — 串行队列重入锁
  let serialBusy = false;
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
    stopRequested = true;
    killAllActive();
    abortActiveDshLead();
  });

  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_MULTIAGENT_VERSION__', value: VERSION });
    table.push({ kind: 'script', placement: 'head', text: UI });
  });


  async function startAgentTurn({ agent, provider, codexProvider, project, phaseId, round, prompt, userText = '', timeoutMs, room = null }) {
    // MARK:room-host — 解耦「是否当前主持」(isHost) 与「是否走 DSH 会话」(isDsh)：
    // 谁当主持谁拿主持角色与超时翻倍，但执行通道一律走各自 provider（仅 dsh provider 走 askDshLead）。
    const isHost = isRoomHost(room, agent.id);
    const isDsh = provider?.kind === 'dsh' || agent.providerId === 'dsh';
    const status = provider ? providerStatus(provider) : (isDsh ? 'dsh' : 'missing');
    // MARK:turn-loop-guard — P0-2 编排层死循环检测：入口处按工作区指纹与规范化请求判重，命中直接返回 loop_broken，不启动 provider。
    // MARK:audit-multi-base-wire — 指纹也要覆盖 agent 实际干活的目录，否则跨目录改动检测不到。
        const beforeFingerprint = await workspaceFingerprintMulti(
          [project?.path, provider?.workdir, ...(Array.isArray(provider?.addDirs) ? provider.addDirs : [])].filter(Boolean)
        ).catch(() => '');
    const loopCheck = turnLoopDetector.checkAndRecord({
      agentId: agent.id,
      projectId: project?.id || '',
      phaseId: phaseId || '',
      userText: userText || prompt,
      fingerprint: beforeFingerprint,
    });
    if (loopCheck.broken) {
      const loopErr = '编排层死循环熔断：120 秒内相同请求已连续触发 ' + loopCheck.count + ' 次且工作区无变化，已跳过本次执行。';
      const pending = await store.appendRoomMessage({
        kind: 'agent', agentId: agent.id,
        text: loopErr,
        status: 'loop_broken', projectId: project?.id || '', phaseId, round,
      });
      if (project) await store.appendProjectLog(project.id, 'room.loop_broken', { agent: agent.name, provider: provider?.name || agent.name, phaseId, round, count: loopCheck.count });
      return { pending, promise: Promise.resolve({ ok: false, status: 'loop_broken', text: '', error: loopErr }) };
    }
    // MARK:cli-ready-guard — cli 类同样要检查 status === 'ready'，与 orchestrateRoom/runProvider 一致，
    // 否则可执行文件缺失时会先建 running 消息再标 failed，而不是走 pending 桥接。
    const canAuto = isDsh || (status === 'ready' && (provider?.kind === 'cli' || provider?.kind === 'api'));
    if (!canAuto) {
      const pending = await store.appendRoomMessage({
        kind: 'agent', agentId: agent.id,
        text: provider?.kind === 'api'
          ? '等待 ' + (provider.name || agent.name) + ' API Key（设置 ' + (provider.apiKeyEnv || 'API_KEY') + ' 后重试）。'
          : provider?.kind === 'dsh'
            ? 'DSH lead 自动执行器当前不可用；回复可直接回填到会议室。'
            : '等待 ' + (provider?.name || agent.name) + ' 接入。把下面的提示词发到应用/网页，再把回复回填到会议室。',
        status: 'pending', prompt, projectId: project?.id || '', phaseId, round,
      });
      if (project) await store.appendProjectLog(project.id, 'room.bridge', { agent: agent.name, provider: provider?.name || agent.name, phaseId, round, instruction: '等待应用/网页桥接' });
      return { pending, promise: Promise.resolve({ ok: false, status: 'bridge', text: '', error: 'bridge' }) };
    }
    const pending = await store.appendRoomMessage({
      kind: 'agent', agentId: agent.id,
      text: isHost && isDsh ? '正在运行 DSH lead…' : (isHost ? '正在运行主持 ' + (provider?.name || agent.name) + '…' : '正在运行 ' + (provider?.name || agent.name) + '…'),
      status: 'running', prompt, projectId: project?.id || '', phaseId, round,
    });
    const promise = (async () => {
      let final = { ok: false, status: 'failed', text: '', error: 'unknown' };
      let usedFallback = false;
      try {
        if (isDsh) {
          final = await askDshLead({ prompt, cwd: project?.path, timeoutMs: timeoutMs || 60000 });
          // MARK:lead-stop-no-fallback — 若用户已点停止，不要再拉起 Codex fallback 子进程。
          if (!final.ok && codexProvider && !stopRequested) {
            usedFallback = true;
            final = await runProvider({ provider: { ...codexProvider, name: agent.name || 'DSH lead', model: process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash' }, agent: { ...agent, name: agent.name || 'DSH lead' }, prompt, cwd: project?.path, timeoutMs: timeoutMs || 60000 });
          }
        } else {
          const runProviderSpec = provider.kind === 'cli'
            ? { ...provider, model: (agent.model && agent.model !== 'inherit') ? agent.model : (provider.model || process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash') }
            : provider;
          final = await runProvider({ provider: runProviderSpec, agent, prompt, cwd: project?.path, timeoutMs });
        }
        const proposals = final.ok ? extractProposals(final.text) : [];
        for (const item of proposals) {
          try { await store.createProposal({ ...item, projectId: project?.id, phaseId, createdBy: agent.id }); }
          catch (e) { ctx.logger?.warn?.('[dsh-multiagent] createProposal failed: %s', e?.message || e); }
        }
        // MARK:model-tag — 每轮把实际使用的模型写在消息开头，会议室里一眼能看出是谁在答、用的哪档
        const modelTag = final.model ? '【' + final.model + '】\n' : '';
        // MARK:mentions — 提取"想听谁补充"，单独存字段，不改正文
        const mentions = final.ok ? extractMentions(final.text) : [];
        // MARK:host-audit-wire — P0-1 宿主假跑审计：执行后比对工作区指纹，违约时在正文末尾追加警告并持久化 audit 字段。
        const afterFingerprint = final.ok
          ? await workspaceFingerprintMulti(
              [project?.path, provider?.workdir, ...(Array.isArray(provider?.addDirs) ? provider.addDirs : [])].filter(Boolean)
            ).catch(() => '')
          : '';
        // MARK:audit-multi-base-wire — 审计的路径基准要含 agent 实际干活的目录，
        // 不能只看 project.path。provider.workdir（agy 写入位置）与 provider.addDirs 都算。
        const usedProvider = isDsh ? (provider || { id: 'dsh', kind: 'dsh', capabilities: { fsRead: true, fsWrite: true, shell: true } }) : provider;
        const extraBases = [
          usedProvider?.workdir,
          ...(Array.isArray(usedProvider?.addDirs) ? usedProvider.addDirs : []),
        ].filter(Boolean);
        const audit = final.ok
          ? auditAgentReply({
              text: final.text,
              provider: usedProvider,
              projectPath: project?.path || '',
              projectPaths: extraBases,
              beforeFingerprint,
              afterFingerprint,
            })
          : null;
        const auditSuffix = audit && audit.flags.length > 0 ? formatAuditWarning(audit) : '';
        // MARK:stdout-loop-status — P0-2 provider 层 runProvider 已内置 createStdoutLoopMonitor，此处透传 loop_broken 状态。
        const finalStatus = final.ok ? 'done' : (final.status === 'loop_broken' ? 'loop_broken' : 'failed');
        await store.updateRoomMessage({
          id: pending.id,
          status: finalStatus,
          text: modelTag + (final.text || final.error || '(empty)') + auditSuffix,
          mentions,
          proposals: proposals.map((p) => p.title),
          ...(audit && audit.flags.length > 0 ? { audit } : {}),
        });
        if (project) await store.appendProjectLog(project.id, 'room.agent', { agent: agent.name, provider: isDsh ? (usedFallback ? 'Codex fallback' : 'DSH API') : (provider?.name || agent.name), phaseId, round, status: finalStatus, proposals: proposals.length, ...(audit && audit.flags.length > 0 ? { auditFlags: audit.flags } : {}), summary: String(final.text || final.error || '').slice(0, 800) });
      } catch (error) {
        final = { ok: false, status: 'failed', text: '', error: String(error?.message || error) };
        try { await store.updateRoomMessage({ id: pending.id, status: 'failed', text: final.error }); } catch {}
      }
      return final;
    })();
    return { pending, promise };
  }


  let activeOrch = null;

  // MARK:with-timeout-fix — 原来两个问题：① 默认兜底 60s，把 agy 自带的 300s 直接
  // 砍掉；② setTimeout 从不 clearTimeout，每次调用都留一个悬挂定时器（自动讨论多轮
  // 会越积越多）。现在兜底抬到 180s，并在 promise 落定后清掉定时器。
  function withTimeout(promise, ms) {
    const budget = Math.max(5000, Number(ms) || 180000);
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, status: 'timeout', text: '', error: 'timeout after ' + budget + 'ms', timedOut: true }), budget);
    });
    return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
  }

  // MARK:summary-helper — 收敛串行与并行两处重复的自动阶段总结阈值判断，并行分支也用最新快照计数。
  async function maybeSummarizeRoom({ projectId, phaseId, hadWork }) {
    if (!hadWork) return;
    try {
      const snapNow = await store.roomSnapshot();
      const threshold = Number(snapNow.room.summaryEveryMessages) || 8;
      const since = snapNow.room.lastSummaryAt || '';
      const recent = snapNow.room.messages.filter((m) => !since || String(m.createdAt || '') > since).length;
      if (recent >= threshold) {
        await store.summarizeRoom({ projectId, phaseId });
      }
    } catch (e) {
      ctx.logger?.warn?.('[dsh-multiagent] auto summarize failed: %s', e?.message || e);
    }
  }

  // MARK:semantic-recall-wire — 只在 room.semanticRecall === true 时调 store.recallMessages；
  // 关闭（含字段缺失的老房间）返回 undefined，buildRoomPrompt 收到的参数与改前完全相同。
  // 召回失败一律吞掉降级为不召回：这是锦上添花的上下文，不能因为它让一轮讨论起不来。
  // MARK:role-recall-query — 新增可选第 4 参数 role（兼容旧 3 参调用），按角色拼后缀召回领域相关历史。
  async function recallForRoom(roomCfg, userText, userMessageId, role) {
    if (roomCfg?.semanticRecall !== true) return undefined;
    try {
      return await store.recallMessages({
        query: buildRecallQuery(userText, role),
        limit: Number(roomCfg.recallTopK) || 8,
        minScore: Number.isFinite(Number(roomCfg.recallMinScore)) ? Number(roomCfg.recallMinScore) : 0.05,
        excludeIds: userMessageId ? [userMessageId] : [],
      });
    } catch (e) {
      ctx.logger?.warn?.('[dsh-multiagent] semantic recall failed: %s', e?.message || e);
      return undefined;
    }
  }

  async function orchestrateRoom({ runId, project, phase, phaseId, userText, userMessageId, memberIds, maxRounds, timeoutMs }) {
    activeOrch = runId;
    let lastRound = 0;
    try {
      const rounds = Math.max(1, Math.min(3, Number(maxRounds) || 2));
      const handoffByAgent = new Map();
      const resultByAgent = new Map();
      await store.setRoomRun({ id: runId, status: 'running', round: 1, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
      for (let round = 1; round <= rounds; round++) {
        if (stopRequested) break;
        lastRound = round;
        const snap = await store.roomSnapshot();
        const codexProvider = (snap.providers || []).find((p) => p.id === 'codex');
        // MARK:semantic-recall-wire — 按 role 缓存本轮召回结果（同 role 复用，不同 role 各自按领域后缀召回）。
        const recallByRole = new Map();
        const started = [];
        for (const agentId of memberIds) {
          if (stopRequested) break;
          const agent = snap.agents.find((a) => a.id === agentId);
          if (!agent) continue;
          // MARK:agent-admin-guard — 停用的成员不参与编排。之前只改了界面展示，
          // 后端照样把它排进去跑，与成员卡上「停用」的语义矛盾。
          if ((agent.adminStatus || 'active') !== 'active') continue;
          const provider = findProviderForAgent(snap.providers, agent);
          // MARK:room-host — 编排层按当前主持判定角色与 handoff 发起方，执行能力按 provider.kind 判定。
          const isHost = isRoomHost(snap.room, agent.id);
          const isDsh = provider?.kind === 'dsh' || agent.providerId === 'dsh';
          const status = isDsh ? 'ready' : (provider ? providerStatus(provider) : 'missing');
          if (!isDsh && !(status === 'ready' && (provider?.kind === 'cli' || provider?.kind === 'api'))) {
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
            recallByRole.set(roleKey, await recallForRoom(snap.room, userText, userMessageId, roleKey));
          }
          const recalled = recallByRole.get(roleKey);
          // MARK:prompt-prune-wire — P1-1 传入 currentUserMsgId，避免本轮用户消息在历史与 userText 中重复出现。
          const prompt = isHost
            ? buildLeadPrompt({ project: project || null, phase: phase ? { name: phase.name, goal: phase.goal } : null, room: snap.room, history: snap.room.messages.map((m) => ({ ...m, agentName: snap.agents.find((a) => a.id === m.agentId)?.name })), userText, currentUserMsgId: userMessageId, round, totalRounds: rounds, recalled })
            : buildRoomPrompt({ agent, provider, project: project || null, phase: phase ? { name: phase.name, goal: phase.goal } : null, room: snap.room, history: snap.room.messages, userText, currentUserMsgId: userMessageId, round, totalRounds: rounds, recalled });
          // MARK:timeout-align — 在这里一次性算定 own（显式传入优先，其次 provider 自带，
          // 最后 180s 兜底），内层 runProvider 收到的就是它；外层 withTimeout 再加 30s 兜底。
          // 之前 orchestrate 路由补了默认 300000 并透传，导致 provider.timeoutMs 被架空。
          const own = Number(timeoutMs) || Number(provider?.timeoutMs) || 180000;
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
        await store.appendRoomMessage({ kind: 'system', text: '【自动讨论 · 第 ' + round + '/' + rounds + ' 轮】' + done + ' 个完成，' + failed + ' 个失败/超时。' + (round < rounds && !stopRequested && done > 0 ? '进入下一轮。' : '进入收口。'), status: 'done', projectId: project?.id || '', phaseId, round });
        if (round < rounds && !stopRequested && done > 0) {
          await store.setRoomRun({ id: runId, status: 'running', round, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
        }
        if (round === rounds || done === 0 || stopRequested) break;
      }
      for (const [agentId, hid] of handoffByAgent) {
        const r = resultByAgent.get(agentId);
        try { await store.updateHandoff({ id: hid, status: r?.ok ? 'done' : 'blocked', evidence: r?.ok ? ['run:' + runId] : [], result: r?.text || r?.error || '' }); } catch {}
      }
      try { await store.summarizeRoom({ projectId: project?.id, phaseId }); } catch {}
      const finalStatus = stopRequested ? 'stopped' : 'done';
      // MARK:orch-round-actual — 提前停止/全败时记录实际执行到的轮次，而不是强写 maxRounds。
      await store.setRoomRun({ id: runId, status: finalStatus, round: lastRound || 1, maxRounds: rounds, agentIds: memberIds, projectId: project?.id || '', phaseId, endedAt: new Date().toISOString() });
    } catch (error) {
      await store.setRoomRun({ id: runId, status: 'failed', error: String(error?.message || error), endedAt: new Date().toISOString() }).catch(() => {});
    } finally {
      activeOrch = null;
      stopRequested = false;
    }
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
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: async (req, res) => {
        // MARK:lock-scope — 这个变量必须在 handler 级。原来解锁兜底写成
        // `if (serialBusy && !activeOrch) serialBusy = false`，于是当后台有正常串行在跑
        // （serialBusy=true, activeOrch=null）时，**任何其他接口抛错**（缺标题的 /api/task、
        // 坏 JSON 的 readBody）都会把这个锁清掉，串行锁被击穿、后续请求直接重入。
        // 现在只有"本请求真的占了锁"才在 catch 里释放。
        let lockHeld = false;
        let orchLockHeld = false;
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
            // MARK:room-attention-api — 在 /api/state 透出 state.room.attention 计数，
            // 仅新增字段，不改动任何现有字段名与类型。
            const att = await store.roomAttention();
            const attention = {
              needsYouCount: att.needsYou.length,
              workingCount: att.working.length,
              doneCount: att.done,
            };
            snap.room = { attention };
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
          if (path === '/api/project') return json(res, 200, { ok: true, project: await store.upsertProject(body) });
          if (path === '/api/phase') return json(res, 200, { ok: true, phase: await store.upsertPhase(body) });
          if (path === '/api/agent') return json(res, 200, { ok: true, agent: await store.upsertAgent(body) });
          if (path === '/api/task') return json(res, 200, { ok: true, task: await store.createTask(body) });
          if (path === '/api/task/update') return json(res, 200, { ok: true, task: await store.updateTask(body) });
          if (path === '/api/task/dispatch') {
            if (body.riskAccepted !== true) return json(res, 400, { ok: false, error: '工程先行协议未确认：先写影响/回滚/日志，再派发' });
            return json(res, 200, { ok: true, ...(await store.dispatchTask(body)) });
          }
          if (path === '/api/run/finish') return json(res, 200, { ok: true, run: await store.finishRun(body) });
          if (path === '/api/room') return json(res, 200, { ok: true, room: await store.updateRoomSettings(body) });
          if (path === '/api/room/members') return json(res, 200, { ok: true, room: await store.setRoomMembers(body) });
          // MARK:room-host — 切换房间主持人并环形轮转 memberAgentIds。
          if (path === '/api/room/host') return json(res, 200, { ok: true, room: await store.setRoomHost(body) });
          if (path === '/api/room/reply') {
            const proposals = extractProposals(body.text);
            const mentions = extractMentions(body.text);
            for (const item of proposals) {
              try { await store.createProposal({ ...item, projectId: body.projectId, phaseId: body.phaseId, createdBy: body.agentId }); }
              catch (e) { ctx.logger?.warn?.('[dsh-multiagent] createProposal failed: %s', e?.message || e); }
            }
            const msg = await replyToAgent({ agentId: body.agentId, text: body.text, status: 'done', projectId: body.projectId, phaseId: body.phaseId, round: body.round, proposals: proposals.map((p) => p.title), mentions });
            if (body.projectId) await store.appendProjectLog(body.projectId, 'room.reply', { agentId: body.agentId, phaseId: body.phaseId, proposals: proposals.length, summary: String(body.text || '').slice(0, 800) });
            return json(res, 200, { ok: true, message: msg, proposals: proposals.length });
          }
          if (path === '/api/provider/open') {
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
          }
          if (path === '/api/handoff') return json(res, 200, { ok: true, handoff: await store.createHandoff(body) });
          if (path === '/api/handoff/update') return json(res, 200, { ok: true, handoff: await store.updateHandoff(body) });
          if (path === '/api/proposal') return json(res, 200, { ok: true, proposal: await store.createProposal(body) });
          if (path === '/api/proposal/decide') return json(res, 200, { ok: true, proposal: await store.decideProposal(body) });
          if (path === '/api/room/summary') return json(res, 200, { ok: true, summary: await store.summarizeRoom(body) });
          // MARK:room-archive-route — 手动触发消息归档（默认不调用，原行为不变）。
          if (path === '/api/room/archive') {
            const archived = await store.archiveOldMessages({
              keepDays: body.keepDays,
              keepCount: body.keepCount,
            });
            return json(res, 200, { ok: true, archived: archived.archived, freedBytes: archived.freedBytes, files: archived.files, compressed: archived.compressed });
          }
          if (path === '/api/room/orchestrate/stop') {
            // MARK:stop-serial — 原来只认 activeOrch，串行队列根本停不下来，
            // 但 409 的文案却在让用户「点停止」。现在两种模式都能停。
            if (!activeOrch && !serialBusy) return json(res, 409, { ok: false, error: '当前没有讨论在运行' });
            stopRequested = true;
            // MARK:hard-stop — 软停只是置旗标，卡在长推理里的 agy/codex/api/lead 还要等几分钟。
            // 这里直接中止活跃子进程、API 请求和 DSH lead 流，体感立刻响应。
            const killed = killAllActive() + (abortActiveDshLead() ? 1 : 0);
            await store.setRoomRun({ status: 'stopping' }).catch(() => {});
            // MARK:stop-parallel-mode — activeOrch 为 'parallel:*' 时标记 mode='parallel'，区分 orchestrate / serial / parallel。
            const mode = activeOrch
              ? (String(activeOrch).startsWith('parallel:') ? 'parallel' : 'orchestrate')
              : 'serial';
            return json(res, 200, { ok: true, runId: activeOrch || null, stopping: true, killed, mode });
          }
          if (path === '/api/room/orchestrate') {
            if (body.riskAccepted !== true) return json(res, 400, { ok: false, error: '工程先行协议未确认：先写影响/回滚/日志，再召集' });
            const userText = String(body.text || '').trim();
            if (!userText) return json(res, 400, { ok: false, error: 'text is required' });
            if (activeOrch) return json(res, 409, { ok: false, error: String(activeOrch).startsWith('parallel:') ? '并行讨论正在运行，等它结束或先点停止' : '已有自动讨论在运行', runId: activeOrch });
            // MARK:mutex-both-ways — 反向也要挡：串行跑着时不允许再拉自动讨论
            if (serialBusy) return json(res, 409, { ok: false, error: '串行讨论正在运行，等它结束或先点停止' });
            // MARK:orch-lock-race — 检查和 activeOrch = runId 之间隔了 4 个 await，
            // 双击能同时通过检查、起两场编排。这里在同步校验之后立刻占锁，
            // 后续若抛错由 handler 级 catch 用 orchLockHeld 释放。
            const runId = 'orch_' + Math.random().toString(16).slice(2, 10);
            activeOrch = runId;
            orchLockHeld = true;
            stopRequested = false;
            // MARK:snapshot-dedup — roomSnapshot 已含 projects/phases，不再重复调 store.summary()。
            const room = await store.roomSnapshot();
            const project = body.projectId ? (room.projects || []).find((p) => p.id === body.projectId) : null;
            const phase = body.phaseId ? (room.phases || []).find((p) => p.id === body.phaseId) : null;
            const phaseId = phase?.id || '';
            const maxRounds = Math.max(1, Math.min(3, Number(body.autoRounds || body.rounds) || 2));
            let memberIds = Array.isArray(body.agentIds) && body.agentIds.length ? body.agentIds : (room.room.autoMemberIds || room.room.memberAgentIds);
            memberIds = [...new Set(memberIds)];
            const userMessage = await store.appendRoomMessage({ kind: 'user', text: userText, status: 'done', projectId: project?.id || '', phaseId, round: 1 });
            if (project) await store.appendProjectLog(project.id, 'room.orchestrate.start', { summary: userText.slice(0, 800), phaseId, maxRounds, agents: memberIds, riskAccepted: true });
            const run = await store.setRoomRun({ id: runId, status: 'running', round: 1, maxRounds, agentIds: memberIds, projectId: project?.id || '', phaseId });
            // （锁已在上面同步占好）
            // 交给 orchestrateRoom 的 finally（它会 activeOrch = null），这里立即放弃持有权
            orchLockHeld = false;
            orchestrateRoom({ runId, project, phase, phaseId, userText, userMessageId: userMessage.id, memberIds, maxRounds, timeoutMs: Number(body.timeoutMs) || 0 }).catch(() => {});
            return json(res, 202, { ok: true, run, userMessage });
          }
          if (path === '/api/room/send' || path === '/api/room/discuss') {
            // MARK:send-lock-early — 重入检查必须在一切写入之前。原来放在
            // appendRoomMessage 之后，连点两次时第二次虽返回 409，但重复的用户消息
            // 已经入库，正在跑的队列下一次取快照还会把它读进去。同时与自动讨论互斥。
            if (serialBusy) return json(res, 409, { ok: false, error: '上一轮串行讨论还在跑，等它结束或先点停止' });
            if (activeOrch) return json(res, 409, { ok: false, error: String(activeOrch).startsWith('parallel:') ? '并行讨论正在运行，等它结束或先点停止' : '自动讨论正在运行，等它结束或先点停止', runId: activeOrch });
            if (body.riskAccepted !== true) return json(res, 400, { ok: false, error: '工程先行协议未确认：先写影响/回滚/日志，再召集' });
            const userText = String(body.text || '').trim();
            if (!userText) return json(res, 400, { ok: false, error: 'text is required' });
            // MARK:serial-lock-race — 检查和置位之间隔了好几个 await，双击仍能穿透。
            // 这里在所有同步校验通过后、第一个 await 之前就把锁占上。
            // MARK:parallel-lock-acquire — 并行分支同样在首个 await 前同步占用 activeOrch（'parallel:<ts>'），
            // 防止并发请求重入，并让 /stop 可命中并行批次；异常时由 handler catch 凭 orchLockHeld 释放。
            const willBeSerial = body.serial !== false;
            if (willBeSerial) {
              serialBusy = true;
              lockHeld = true;
            } else {
              activeOrch = 'parallel:' + Date.now();
              orchLockHeld = true;
              stopRequested = false;
            }
            const room = await store.roomSnapshot();
            const project = body.projectId ? (room.projects || []).find((p) => p.id === body.projectId) : null;
            const phase = body.phaseId ? (room.phases || []).find((p) => p.id === body.phaseId) : null;
            const phaseId = phase?.id || '';
            const round = Math.max(1, Number(body.round) || 1);
            const totalRounds = Math.max(round, Number(body.totalRounds) || round);
            const userMessage = await store.appendRoomMessage({ kind: 'user', text: userText, status: 'done', projectId: project?.id || '', phaseId, round });
            if (project) await store.appendProjectLog(project.id, 'room.user', { summary: userText.slice(0, 800), phaseId, round, riskAccepted: true });
            const bridgeEnabled = body.bridgeEnabled === true || (body.bridgeEnabled !== false && room.room.bridgeEnabled === true);
            let memberIds = Array.isArray(body.agentIds) && body.agentIds.length ? body.agentIds : (room.room.autoMemberIds || room.room.memberAgentIds);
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
                const p = findProviderForAgent(provs, ag);
                const kind = p?.kind || '';
                return kind !== 'app' && kind !== 'web';
              });
            }
            const replies = [];
            const startedList = [];

            // MARK:serial-round — 并行时每个 agent 收到的是同一份历史（本轮的其他人还在
            // "running"），结果就是三个人各自把同一件事说一遍。前几轮实测：qwen / glm /
            // kimi 的分层几乎逐字重合。改成串行：每启动下一个之前重新取快照，后来者
            // 就能看见前面已经完成的结论，把话说到别人没说到的地方。
            // HTTP 立即返回，串行在后台跑，前端轮询房间即可。
            const serial = body.serial !== false;

            async function buildAndStart(agentId, snap) {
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
              const hist = (snap.room && snap.room.messages) || room.room.messages;
              // MARK:semantic-recall-wire — 串行模式下每个 agent 前都会重算，后来者能召回前面刚完成的结论；按 role 拼后缀实现分工召回。
              // MARK:lead-recalled-wire — 主持同样走语义召回，固定用 'lead' 作为 role 命中 ROLE_RECALL_SUFFIX.lead。
              const recalled = await recallForRoom(activeRoom, userText, userMessage.id, isHost ? 'lead' : (agent.role || provider?.role));
              // MARK:prompt-prune-wire — P1-1 传入 currentUserMsgId，避免本轮用户消息在历史与 userText 中重复出现。
              const prompt = isHost
                ? buildLeadPrompt({
                    project: project || null,
                    phase: phase ? { name: phase.name, goal: phase.goal } : null,
                    room: activeRoom,
                    history: hist.map((m) => ({ ...m, agentName: agentsList.find((a) => a.id === m.agentId)?.name })),
                    userText,
                    currentUserMsgId: userMessage.id,
                    recalled,
                  })
                : buildRoomPrompt({
                    agent, provider,
                    project: project || null,
                    phase: phase ? { name: phase.name, goal: phase.goal } : null,
                    room: activeRoom,
                    history: hist,
                    userText,
                    currentUserMsgId: userMessage.id,
                    round, totalRounds,
                    recalled,
                  });
              // MARK:serial-own — startAgentTurn 只返回 { pending, promise }，原来 serial 里
              // 想读 st.provider.timeoutMs 永远拿到 undefined，own 就恒为 180s，agy 的 300s
              // 又被打回去。这里把算好的 own 和 agent/provider 一起挂到返回值上。
              const own = Number(body.timeoutMs) || Number(provider?.timeoutMs) || 180000;
              const started = await startAgentTurn({ agent, provider, codexProvider, project, phaseId, round, prompt, userText, timeoutMs: own, room: activeRoom });
              startedList.push(started);
              replies.push(started.pending);
              started.own = own;
              started.provider = provider;
              started.agent = agent;
              return started;
            }

            if (serial) {
              // MARK:serial-lock-and-summary — 原来两个问题：
              // ① 连点两次「召集」会各起一条后台串行队列，两批 agent 交叉跑、消息错乱；
              // ② 提前 return 导致下面 MARK:summary-after-done 那段永远走不到，
              //    serial（默认模式）从来没有生成过阶段总结。
              // 现在：用一个模块级 serialBusy 挡住重入，并在队列跑完后按同样阈值触发总结。
              // （重入检查已提前到路由入口，这里不再重复）
              // （锁已在路由入口占好，这里是幂等的保险）
              // MARK:serial-stop-reset — 点过一次停止后 stopRequested 会一直是 true，
              // 之后所有串行讨论都在第一个 agent 秒退。启动时和结束时都要复位。
              stopRequested = false;
              // MARK:serial-lock-handoff — 与 /orchestrate 一致：在启动后台任务前移交锁持有权，
              // 否则后续 json(res, ...) 抛错会进 handler catch 把正在运行的后台 serialBusy 清零。
              lockHeld = false;
              void (async () => {
                const serialStarted = [];
                try {
                  for (const agentId of memberIds) {
                    // MARK:serial-stop — 每轮开始前检查停止旗标，让 /stop 真的能中止串行
                    if (stopRequested) {
                      ctx.logger?.info?.('[dsh-multiagent] serial 收到停止请求，停在 ' + agentId);
                      break;
                    }
                    try {
                      // MARK:serial-tail-prune — P1-4 串行分支改用轻量 roomMessagesTail 刷新历史，避免每个 agent 前全量 structuredClone roomSnapshot。
                      const messages = await store.roomMessagesTail();
                      const snap = { room: { ...room.room, messages }, agents: room.agents, providers: room.providers };
                      const st = await buildAndStart(agentId, snap);
                      if (st) {
                        serialStarted.push(st);
                        // MARK:serial-timeout — 原��裸 await st.promise，一旦底层某个没有超时
                        // 的调用挂住（dsh-lead 的 workspace.create 等），serialBusy 会一直 true
                        // 到进程重启。这里套一层 withTimeout 兜底。
                        const resItem = await withTimeout(st.promise, turnBudgetMs(st.agent, st.own, 180000, snap.room)).catch(() => null);
                        if (resItem?.timedOut && st.pending?.id) {
                          await store.updateRoomMessage({ id: st.pending.id, onlyIfStatus: 'running', status: 'failed', text: resItem.error || 'timeout' }).catch(() => {});
                        }
                      }
                    } catch (e) {
                      ctx.logger?.warn?.('[dsh-multiagent] serial item failed: %s', e?.message || e);
                    }
                  }
                  if (!stopRequested) {
                    await maybeSummarizeRoom({ projectId: project?.id, phaseId, hadWork: serialStarted.length > 0 });
                  }
                } catch (e) {
                  ctx.logger?.warn?.('[dsh-multiagent] serial loop failed: %s', e?.message || e);
                } finally {
                  // MARK:serial-orch-close — /stop 在串行模式下会把 room.orch.status 写成
                  // stopping，必须在释放 serialBusy 之前完成收口（写 stopped + endedAt），
                  // 避免释放锁后新请求启动、旧 finally 的异步回写把新 run 状态冲掉。
                  try {
                    const s3 = await store.roomSnapshot();
                    if (s3?.room?.orch?.status === 'stopping') {
                      await store.setRoomRun({ status: 'stopped', endedAt: new Date().toISOString() });
                    }
                  } catch {}
                  finally {
                    serialBusy = false;
                    stopRequested = false;
                  }
                }
              })();
              return json(res, 200, { ok: true, userMessage, replies: [], serial: true, note: '串行模式：后台逐个执行，跑完会自动生成阶段总结' });
            }
            // MARK:parallel-lock-and-timeout — 并行分支全程持有 activeOrch('parallel:*') 锁：
            // ① 防止并发 send/orchestrate 重入；② 让 /stop 能识别并中止并行批次；
            // ③ 给每个 agent promise 套上 withTimeout(p, turnBudgetMs(...))，超时立即将消息标为 failed（超时未完成），
            // 其余成员继续按 allSettled 跑完；④ 无论正常结束或异常，finally 必然收口 stopping 状态并释放锁。
            for (const agentId of memberIds) {
              if (stopRequested) break;
              try {
                await buildAndStart(agentId, room);
              } catch (e) {
                ctx.logger?.warn?.('[dsh-multiagent] parallel item start failed: %s', e?.message || e);
              }
            }
            // MARK:summary-after-done — 阶段总结必须等本轮全员 settle 之后再生成。
            // 原来这里在 for 循环刚结束就调 summarizeRoom，此时消息全是 "running"，
            // 于是总结读到的立场写成「Qwen：正在运行 Qwen…」，等于拿空结果当结论。
            if (startedList.length) {
              // 移交 activeOrch 持有权给后台收尾任务，避免后续 json(res, ...) 抛错在 catch 里误释放。
              orchLockHeld = false;
              void (async () => {
                try {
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
                  if (!stopRequested) {
                    await maybeSummarizeRoom({ projectId: project?.id, phaseId, hadWork: true });
                  }
                } catch (e) {
                  ctx.logger?.warn?.('[dsh-multiagent] parallel batch failed: %s', e?.message || e);
                } finally {
                  try {
                    const s3 = await store.roomSnapshot();
                    if (s3?.room?.orch?.status === 'stopping') {
                      await store.setRoomRun({ status: 'stopped', endedAt: new Date().toISOString() });
                    }
                  } catch {}
                  finally {
                    activeOrch = null;
                    stopRequested = false;
                  }
                }
              })();
            } else {
              try {
                const s3 = await store.roomSnapshot();
                if (s3?.room?.orch?.status === 'stopping') {
                  await store.setRoomRun({ status: 'stopped', endedAt: new Date().toISOString() });
                }
              } catch {}
              activeOrch = null;
              orchLockHeld = false;
              stopRequested = false;
            }
            return json(res, 200, { ok: true, userMessage, replies, autoSummary: null });
          }
          return json(res, 404, { ok: false, error: 'not found' });
        } catch (error) {
          // MARK:lock-scope — 只释放本请求自己占的锁。不能凭 (serialBusy && !activeOrch)
          // 判断——那会把后台正在跑的串行锁也一起清掉。
          if (lockHeld) { serialBusy = false; lockHeld = false; }
          if (orchLockHeld) { activeOrch = null; orchLockHeld = false; }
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
    description: '把任务派发给一个 Agent，生成可直接交给 DSH subagent/新会话的执行提示词，并记录 run。',
    parameters: {
      taskId: { type: 'string', required: true }, agentId: { type: 'string' },
      riskAccepted: { type: 'boolean', description: '必须为 true：已写影响对象/方式/最坏结果/回滚/镜像模拟/独立日志', required: true },
    },
    output: { schema: { type: 'string' }, render: (_a, value) => text(value) },
    async execute(args) {
      if (args.riskAccepted !== true) return JSON.stringify({ ok: false, error: '工程先行协议未确认：先写影响/回滚/独立日志' }, null, 2);
      return JSON.stringify(await store.dispatchTask(args), null, 2);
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
      const msg = await replyToAgent({ agentId: args.agentId, text: args.text, status: 'done', projectId: args.projectId });
      if (args.projectId) await store.appendProjectLog(args.projectId, 'room.reply', { agentId: args.agentId, summary: String(args.text || '').slice(0, 800) });
      return JSON.stringify(msg, null, 2);
    },
  });
}

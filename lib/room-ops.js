// MARK:room-ops — 从 index.js 路由 handler 里抽出来的纯逻辑：不依赖 ctx / webServer / 模块级 store，
// 全部通过参数注入，因而可以用 createStore(tmpdir) 直接单测（index.js 顶层会 createStore() 打真实 state，测试不能 import 它）。
import { extractMentions } from './providers.js';

// MARK:room-lock — 收敛原 index.js 中五个分散锁变量（serialBusy / activeOrch / stopRequested /
// lockHeld / orchLockHeld）为单一状态机 + token 归属释放，消除模式误判与异常误释放。
export function createRoomLock() {
  const state = { mode: 'idle', id: null, stopRequested: false };
  let token = 0;

  return {
    get mode() { return state.mode; },
    get id() { return state.id; },
    get stopRequested() { return state.stopRequested; },
    isBusy() { return state.mode !== 'idle'; },
    snapshot() { return { mode: state.mode, id: state.id, stopRequested: state.stopRequested }; },
    acquire(mode, id = null) {
      if (state.mode !== 'idle') return null;
      if (mode !== 'serial' && mode !== 'parallel' && mode !== 'orchestrate') {
        throw new Error('invalid roomLock mode: ' + mode);
      }
      const myToken = ++token;
      state.mode = mode;
      state.id = id;
      state.stopRequested = false;
      let owned = true;
      const release = () => {
        if (!owned) return false;
        owned = false;
        if (token === myToken) {
          state.mode = 'idle';
          state.id = null;
          state.stopRequested = false;
          return true;
        }
        return false;
      };
      return {
        mode,
        id,
        release,
        handoff() {
          if (!owned) return () => false;
          owned = false;
          let bgOwned = true;
          return () => {
            if (!bgOwned) return false;
            bgOwned = false;
            if (token === myToken) {
              state.mode = 'idle';
              state.id = null;
              state.stopRequested = false;
              return true;
            }
            return false;
          };
        },
      };
    },
    requestStop() {
      state.stopRequested = true;
    },
  };
}

export function extractProposals(text) {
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

// MARK:room-reply-shared — HTTP /api/room/reply 与 MCP 工具 multiagent_room_reply 共用的回填流程。
// 原来 HTTP 路由先 createProposal 再 replyToAgent：缺 agentId 时提案已落盘、回填却抛 400，留下孤儿提案；
// MCP 工具则完全不提取 proposals / mentions，两条入口行为分裂。
// 现在顺序固定为：① 同步校验 ② replyRoomMessage 原子落盘（它自己也会校验） ③ 成功后才建提案 ④ 写项目日志。
export async function handleRoomReply({ store, body = {}, logger = null }) {
  const agentId = String(body.agentId == null ? '' : body.agentId).trim();
  if (!agentId) throw new Error('agentId is required');
  if (!String(body.text == null ? '' : body.text).trim()) throw new Error('reply text is required');
  const proposals = extractProposals(body.text);
  const mentions = extractMentions(body.text);
  const message = await store.replyRoomMessage({
    agentId, text: body.text, status: 'done',
    projectId: body.projectId || '', phaseId: body.phaseId || '', round: body.round || 0,
    proposals: proposals.map((p) => p.title), mentions,
    // MARK:write-coalesce-turn — 与消息回填在同一原子 mutate 内落盘提案，失败整批回滚，绝不留孤儿提案。
    proposalItems: proposals.map((item) => ({ ...item, projectId: body.projectId, phaseId: body.phaseId, createdBy: agentId })),
  });
  if (body.projectId) {
    await store.appendProjectLog(body.projectId, 'room.reply', { agentId, phaseId: body.phaseId, proposals: proposals.length, summary: String(body.text || '').slice(0, 800) });
  }
  return { message, proposals };
}

// MARK:stop-no-pollute — /api/room/orchestrate/stop 的核心逻辑。
// 原来先 killAllActive() 再无 id 地 setRoomRun({ status: 'stopping' })：子进程秒退时后台 finally
// 可能先跑完收口，随后这里才把 room.orch 写成 stopping → 永久卡住；串行/并行模式下 room.orch
// 根本不属于它们，无 id 写入还会覆盖上一场已完成 orchestrate 的历史状态。
// 现在：只有 orchestrate 模式才写 stopping，带 id + onlyIfStatus:'running'（run 已收口就不动），
// 且在 killAll() 之前写完，orchestrateRoom 对停止的反应（写 stopped）一定排在它后面。
export async function stopRoomRun({ lock, store, killAll }) {
  const snap = lock.snapshot();
  if (snap.mode === 'idle') return { code: 409, body: { ok: false, error: '当前没有讨论在运行' } };
  lock.requestStop();
  if (snap.mode === 'orchestrate') {
    await store.setRoomRun({ id: snap.id, status: 'stopping', onlyIfStatus: 'running' }).catch(() => {});
  }
  const killed = killAll();
  return { code: 200, body: { ok: true, runId: snap.mode === 'serial' ? null : snap.id, stopping: true, killed, mode: snap.mode } };
}

// MARK:task-executor — 单点攻坚后台执行器：与圆桌共用 runProvider / askDshLead / resolveProviderRunability /
// resolveTimeoutMs 内核，但拥有独立的并发队列（默认 maxConcurrent=2），不占用圆桌 roomLock。
// 约束：
//   1. 不套外层死超时，完全走 provider 内部现有的 idle 超时判据；
//   2. 排队轮到执行时再次校验 agent.adminStatus（防止排队期间被停用）；
//   3. 任何失败 / 不可自动运行 / 异常一律收敛到 store.finishRun(failed/loop_broken)，绝不滞留 queued。
export function createTaskExecutor({
  store,
  runProvider,
  askDshLead,
  resolveProviderRunability,
  resolveTimeoutMs,
  logger = null,
  maxConcurrent = 2,
}) {
  const limit = Math.max(1, Number(maxConcurrent) || 2);
  const queue = [];
  const activeRunIds = new Set();
  const idleWaiters = [];
  let active = 0;

  function notifyIdleIfReady() {
    if (active === 0 && queue.length === 0) {
      while (idleWaiters.length) {
        const resolve = idleWaiters.shift();
        try { resolve(); } catch {}
      }
    }
  }

  async function executeOne(job) {
    try {
      const snap = await store.summary();
      const existing = (snap.runs || []).find((r) => r.id === job.runId);
      if (existing && existing.status !== 'queued') {
        return;
      }
      const agent = (snap.agents || []).find((a) => a.id === job.agentId);
      if (!agent) {
        await store.finishRun({ id: job.runId, status: 'failed', result: '执行前校验失败：找不到 agent（' + job.agentId + '）' });
        return;
      }
      // adminStatus 二次校验：排队期间成员可能被停用
      const admin = agent.adminStatus || 'active';
      if (admin !== 'active') {
        await store.finishRun({ id: job.runId, status: 'failed', result: '排队期间成员已停用（adminStatus=' + admin + '），已跳过执行' });
        return;
      }
      const providers = snap.providers || [];
      const provider = providers.find((p) => p.id === agent.providerId || p.id === agent.id) || null;
      const codexProvider = providers.find((p) => p.id === 'codex') || null;
      const project = (snap.projects || []).find((p) => p.id === job.projectId) || null;
      const runability = resolveProviderRunability(agent, provider, providers);
      if (!runability.canRun) {
        await store.finishRun({
          id: job.runId,
          status: 'failed',
          result: '执行通道不可自动运行（kind=' + (runability.kind || 'unknown') + ', reason=' + (runability.reason || 'unavailable') + '）',
        });
        return;
      }

      const started = await store.startRun({ id: job.runId });
      if (!started || !started.started) {
        return;
      }

      let final = { ok: false, status: 'failed', text: '', error: 'unknown' };
      if (runability.isDsh) {
        const dshTimeout = resolveTimeoutMs({ timeoutMs: job.timeoutMs, provider, fallback: 60000 });
        final = await askDshLead({ prompt: job.prompt, cwd: project?.path, timeoutMs: dshTimeout });
        if (!final?.ok && codexProvider) {
          final = await runProvider({
            provider: { ...codexProvider, name: agent.name || 'DSH lead', model: process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash' },
            agent: { ...agent, name: agent.name || 'DSH lead' },
            prompt: job.prompt,
            cwd: project?.path,
            timeoutMs: dshTimeout,
          });
        }
      } else {
        const ownTimeout = resolveTimeoutMs({ timeoutMs: job.timeoutMs, provider, fallback: 180000 });
        const runProviderSpec = provider.kind === 'cli'
          ? { ...provider, model: (agent.model && agent.model !== 'inherit') ? agent.model : (provider.model || process.env.DSH_CODEX_ROOM_MODEL || 'deepseek-flash') }
          : provider;
        final = await runProvider({
          provider: runProviderSpec,
          agent,
          prompt: job.prompt,
          cwd: project?.path,
          timeoutMs: ownTimeout,
        });
      }

      const finalStatus = final?.ok
        ? 'done'
        : (final?.status === 'loop_broken' ? 'loop_broken' : 'failed');
      const modelTag = final?.model ? '【' + final.model + '】\n' : '';
      const resultText = final?.ok
        ? modelTag + (final.text || '(empty)')
        : ('执行失败：' + String(final?.error || final?.text || 'unknown error').slice(0, 4000));
      await store.finishRun({ id: job.runId, status: finalStatus, result: resultText });
    } catch (error) {
      const msg = '执行器异常：' + String(error?.message || error);
      logger?.warn?.('[dsh-multiagent] task executor failed for %s: %s', job.runId, msg);
      try {
        await store.finishRun({ id: job.runId, status: 'failed', result: msg });
      } catch {}
    } finally {
      active = Math.max(0, active - 1);
      activeRunIds.delete(job.runId);
      drain();
    }
  }

  function drain() {
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active++;
      activeRunIds.add(job.runId);
      void executeOne(job);
    }
    notifyIdleIfReady();
  }

  function enqueue(dispatched, opts = {}) {
    if (!dispatched?.run?.id) throw new Error('dispatched.run.id is required');
    const job = {
      runId: dispatched.run.id,
      taskId: dispatched.task?.id || dispatched.run.taskId || '',
      agentId: dispatched.agent?.id || dispatched.run.agentId || '',
      projectId: dispatched.project?.id || dispatched.run.projectId || '',
      prompt: dispatched.prompt || dispatched.run.prompt || '',
      timeoutMs: Number(opts.timeoutMs) || 0,
    };
    queue.push(job);
    drain();
    return {
      queued: true,
      activeCount: active,
      queuedCount: queue.length,
      maxConcurrent: limit,
    };
  }

  function stats() {
    return {
      activeCount: active,
      queuedCount: queue.length,
      maxConcurrent: limit,
      runningRunIds: Array.from(activeRunIds),
    };
  }

  function whenIdle() {
    if (active === 0 && queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return { enqueue, stats, whenIdle };
}

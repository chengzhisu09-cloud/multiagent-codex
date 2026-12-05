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
  });
  for (const item of proposals) {
    try { await store.createProposal({ ...item, projectId: body.projectId, phaseId: body.phaseId, createdBy: agentId }); }
    catch (e) { logger?.warn?.('[dsh-multiagent] createProposal failed: %s', e?.message || e); }
  }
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

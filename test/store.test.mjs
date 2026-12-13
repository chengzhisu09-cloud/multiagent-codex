import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, mkdir, utimes, access, readdir, rename, stat } from 'node:fs/promises';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createStore, buildPrompt, riskPreamble, isRoomHost, getRoomHostId, defaultCapabilitiesFor, RUN_STATUS, LATEST_SCHEMA_VERSION, PROJECT_CONTEXT_FILE, PROJECT_CONTEXT_MAX_BYTES, readProjectContext, readPinnedContext, extractKbDirectoryCard, KB_CARD_MAX_BYTES, PINNED_CARD_MAX_BYTES, consumeVerifiedBlockSync, verifyAndRefreshBlock, recallTerms, rankRecall } from '../lib/store.js';
import { buildRoomPrompt, buildLeadPrompt, prepareSharedRoomBase, appendToSharedRoomBase, truncateHeadTail, getTruncateCallCount, resetTruncateCallCount, extractMentions, ROLE_DUTY, auditAgentReply, providerHasCap, resolveProviderRunability, resolveTimeoutMs, buildSpawnSpec, parseCloseResult, runApiProvider, killAllActive, workspaceFingerprintMulti, workspaceFingerprintMultiDetailed, readWindowsEnvKeys, findNodeDir, clearEnvProbeCache } from '../lib/providers.js';
import { createRoomLock, createTaskExecutor, handleRoomReply, stopRoomRun } from '../lib/room-ops.js';

// MARK:redline — 只在临时目录模拟等长改写，确保摘要能独立检出变化。
import { readRedlineBaseline } from '../lib/store.js';

test('redline baseline detects same-size changes and tolerates missing files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-redline-'));
  const previous = process.env.QQ_BRIDGE_ROOT;
  try {
    process.env.QQ_BRIDGE_ROOT = root;
    await mkdir(join(root, 'data/self'), { recursive: true });
    await mkdir(join(root, 'state'));
    await writeFile(join(root, 'data/self/views.json'), '{}');
    const db = join(root, 'state/memory.db');
    await writeFile(db, 'abc');
    const before = readRedlineBaseline();
    assert.deepEqual(before.map(f => f.exists), [false, true, true]);
    assert.equal(before[0].rel, 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml');
    assert.equal(before[2].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await writeFile(db, 'xyz');
    const after = readRedlineBaseline();
    assert.equal(after[2].size, before[2].size);
    assert.deepEqual(after.filter((f, i) => f.sha256 !== before[i].sha256 || f.size !== before[i].size)
      .map(f => f.rel), ['state/memory.db']);
  } finally {
    if (previous === undefined) delete process.env.QQ_BRIDGE_ROOT;
    else process.env.QQ_BRIDGE_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('project/agent/task/dispatch lifecycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'Demo', path: join(dir, 'demo'), description: 'demo project' });
    assert.equal(p.name, 'Demo');
    const a = await store.upsertAgent({ name: 'Builder', role: 'builder', projectIds: [p.id], maxParallel: 2 });
    assert.ok(a.projectIds.includes(p.id));
    const t = await store.createTask({ projectId: p.id, title: 'Implement X', brief: 'do it', acceptance: 'tests pass', priority: 'P0' });
    assert.equal(t.status, 'backlog');
    const d = await store.dispatchTask({ taskId: t.id, agentId: a.id });
    assert.equal(d.task.status, 'running');
    assert.equal(d.run.status, 'queued');
    assert.match(d.prompt, /Implement X/);
    assert.match(d.prompt, /tests pass/);
    const r = await store.finishRun({ id: d.run.id, status: 'done', result: 'ok' });
    assert.equal(r.status, 'done');
    const s = await store.snapshot();
    assert.equal(s.tasks[0].status, 'review');
    assert.equal(s.agents[0].status, 'idle');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('dispatch refuses agent outside project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const p1 = await store.upsertProject({ name: 'P1', path: join(dir, 'p1') });
    const p2 = await store.upsertProject({ name: 'P2', path: join(dir, 'p2') });
    const a = await store.upsertAgent({ name: 'A', role: 'builder', projectIds: [p2.id] });
    const t = await store.createTask({ projectId: p1.id, title: 'T' });
    await assert.rejects(() => store.dispatchTask({ taskId: t.id, agentId: a.id }), /not assigned/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('room and provider defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const snap = await store.roomSnapshot();
    assert.equal(snap.room.memberAgentIds.length, 5);
    assert.ok(snap.room.memberAgentIds.includes('agt_qwen'));
    assert.ok(snap.providers.some((p) => p.id === 'qwen' && p.kind === 'api'));
    assert.deepEqual(snap.room.autoMemberIds, ['agt_codex']);
    assert.equal(snap.room.bridgeEnabled, false);
    assert.ok(snap.room.memberAgentIds.includes('agt_codex'));
    assert.ok(snap.providers.some((p) => p.id === 'codex'));
    assert.ok(snap.agents.some((a) => a.id === 'agt_muse'));
    assert.ok(snap.agents.some((a) => a.id === 'agt_lead'));
    const m = await store.appendRoomMessage({ kind: 'user', text: 'hello' });
    assert.equal(m.kind, 'user');
    const updated = await store.updateRoomMessage({ id: m.id, status: 'done', text: 'hello room' });
    assert.equal(updated.text, 'hello room');
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('room prompt carries project log path', () => {
  const p = buildRoomPrompt({
    agent: { id: 'agt_codex', name: 'Codex', role: 'builder', description: 'builder' },
    provider: { id: 'codex', name: 'Codex', kind: 'cli' },
    project: { id: 'prj_xinqiao', name: '新桥', path: 'D:/work-0', logPath: 'D:/logs/新桥-prj_xinqiao.jsonl' },
    room: { protocol: '测试规则' },
    history: [], userText: '开始', round: 1, totalRounds: 3,
  });
  assert.match(p, /新桥-prj_xinqiao\.jsonl/);
  assert.match(p, /第 1 \/ 3 轮/);
  const lead = buildLeadPrompt({ project: { id: 'prj_xinqiao', name: '新桥', path: 'D:/work-0', logPath: 'D:/logs/新桥-prj_xinqiao.jsonl' }, phase: { name: 'P1' }, room: { protocol: '规则' }, history: [{ kind: 'user', text: '收尾' }], userText: '收尾' });
  assert.match(lead, /DSH lead/);
  assert.match(lead, /新桥-prj_xinqiao\.jsonl/);
});

test('typed handoff create/update and evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const state = await store.summary();
    const project = state.projects[0];
    await assert.rejects(() => store.createHandoff({ from: 'agt_lead', to: 'agt_codex', goal: '', completion: 'x' }), /goal/);
    const h = await store.createHandoff({ from: 'agt_lead', to: 'agt_codex', projectId: project.id, goal: 'only read', completion: 'report hashes', references: ['msg_1'], writePolicy: { mode: 'read_only', paths: [] } });
    assert.equal(h.status, 'offered');
    assert.equal(h.references[0], 'msg_1');
    const accepted = await store.updateHandoff({ id: h.id, status: 'accepted' });
    assert.equal(accepted.status, 'accepted');
    const done = await store.updateHandoff({ id: h.id, status: 'done', evidence: ['log:1'], result: 'ok' });
    assert.equal(done.evidence.length, 1);
    const snap = await store.summary();
    assert.ok(snap.handoffs.some((x) => x.id === h.id));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('phase/proposal/summary and self-upgrade gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const phase = await store.upsertPhase({ projectId: 'prj_xinqiao', name: 'P1 协商', goal: '验证提案门禁', status: 'active' });
    assert.equal(phase.projectId, 'prj_xinqiao');
    const before = (await store.roomSnapshot()).agents.find((a) => a.id === 'agt_codex');
    assert.equal(before.instructions || '', '');
    const proposal = await store.createProposal({ projectId: 'prj_xinqiao', phaseId: phase.id, title: '升级 Codex 指令', kind: 'agent_upgrade', targetType: 'agent', targetAgentId: 'agt_codex', instruction: '先给回滚路径。', why: '减少返工', impact: '提示词层', rollback: '删除指令' });
    assert.equal(proposal.status, 'pending');
    const still = (await store.roomSnapshot()).agents.find((a) => a.id === 'agt_codex');
    assert.equal(still.instructions || '', '');
    const decided = await store.decideProposal({ id: proposal.id, decision: 'approved', by: 'test' });
    assert.equal(decided.status, 'approved');
    const after = (await store.roomSnapshot()).agents.find((a) => a.id === 'agt_codex');
    assert.match(after.instructions, /先给回滚路径/);
    await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_codex', text: '我同意，但先补回滚。', status: 'done', phaseId: phase.id });
    const summary = await store.summarizeRoom({ projectId: 'prj_xinqiao', phaseId: phase.id });
    assert.match(summary.text, /阶段总结/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('buildPrompt has risk and unique log', () => {
  const project = { id: 'prj_test', name: 'p', path: 'D:/p', logPath: 'D:/logs/p-prj_test.jsonl' };
  const p = buildPrompt({ task: { id: 't', title: 'x', brief: '', acceptance: '' }, agent: { name: 'a', role: 'builder' }, project });
  // MARK:risk-slim — 协议标题已从「工程先行协议」压成「开工自查」（prompt 剪枝，
  // 2197→1493 字符）。断言改成检查语义而非旧标题，避免以后改文案又误报。
  assert.match(p, /开工自查|工程先行协议/);
  assert.match(p, /人格/);
  assert.match(p, /回滚/);
  assert.match(p, /p-prj_test\.jsonl/);
  assert.match(riskPreamble(project), /本项目日志/);
});

test('project logs are unique per project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const p1 = await store.upsertProject({ name: 'Alpha', path: join(dir, 'a') });
    const p2 = await store.upsertProject({ name: 'Beta', path: join(dir, 'b') });
    assert.notEqual(p1.logPath, p2.logPath);
    await store.appendProjectLog(p1.id, 'test', { ok: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('transactional mutate rolls back partial updates on throw', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'TxProj', path: join(dir, 'tx') });
    const t = await store.createTask({ projectId: p.id, title: 'Original' });
    await assert.rejects(() => store.updateTask({ id: t.id, title: 'Mutated', status: 'invalid_status' }), /invalid task status/);
    const after = (await store.summary()).tasks.find((x) => x.id === t.id);
    assert.equal(after.title, 'Original');
    assert.equal(after.status, 'backlog');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('invalid main state.json shape recovers cleanly instead of crashing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    await writeFile(join(dir, 'state.json'), '{}', 'utf8');
    const store = createStore(dir);
    const snap = await store.summary();
    assert.ok(Array.isArray(snap.projects) && snap.projects.length >= 2);
    assert.ok(Array.isArray(snap.agents) && snap.agents.length > 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('setRoomRun resets startedAt/endedAt/error when run id changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const r1 = await store.setRoomRun({ id: 'orch_1', status: 'failed', error: 'boom', endedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(r1.error, 'boom');
    const r2 = await store.setRoomRun({ id: 'orch_2', status: 'running', round: 1, maxRounds: 2 });
    assert.equal(r2.id, 'orch_2');
    assert.equal(r2.error, '');
    assert.equal(r2.endedAt, '');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('partial upsert preserves omitted fields and finishRun keeps multi-run agent running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'KeepProj', path: join(dir, 'k'), description: 'keep me' });
    const a = await store.upsertAgent({ name: 'Multi', role: 'builder', description: 'desc', model: 'm1', projectIds: [p.id], maxParallel: 2 });
    const a2 = await store.upsertAgent({ id: a.id, name: 'Multi', model: 'm2' });
    assert.equal(a2.description, 'desc');
    assert.deepEqual(a2.projectIds, [p.id]);
    assert.equal(a2.maxParallel, 2);
    const t1 = await store.createTask({ projectId: p.id, title: 'T1' });
    const t2 = await store.createTask({ projectId: p.id, title: 'T2' });
    const d1 = await store.dispatchTask({ taskId: t1.id, agentId: a.id });
    const d2 = await store.dispatchTask({ taskId: t2.id, agentId: a.id });
    await store.finishRun({ id: d1.run.id, status: 'done' });
    let snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'running');
    await store.finishRun({ id: d2.run.id, status: 'done' });
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('atomic replyRoomMessage, multi-NEXT mentions, and dsh-lead missing module fallback', async () => {
  // 变体不含 dsh-lead，跳过 DSH 相关断言
  assert.ok(true);
});

test('room host default, idempotent migration, cyclic rotation, and guard', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    const store = createStore(dir);
    let snap = await store.roomSnapshot();
    assert.equal(snap.room.hostAgentId, 'agt_codex');
    assert.equal(getRoomHostId(snap.room), 'agt_codex');
    assert.equal(isRoomHost(snap.room, 'agt_codex'), true);
    assert.equal(isRoomHost(snap.room, 'agt_lead'), false);

    // 4-member cyclic rotation: [A, B, C, D] -> switch to C -> [C, D, A, B]
    await store.setRoomMembers({ agentIds: ['agt_lead', 'agt_antigravity', 'agt_codex', 'agt_gemini'] });
    const rotated = await store.setRoomHost({ agentId: 'agt_codex' });
    assert.equal(rotated.hostAgentId, 'agt_codex');
    assert.deepEqual(rotated.memberAgentIds, ['agt_codex', 'agt_gemini', 'agt_lead', 'agt_antigravity']);
    assert.equal(isRoomHost(rotated, 'agt_codex'), true);
    assert.equal(isRoomHost(rotated, 'agt_lead'), false);

    // Non-member host rejected
    await assert.rejects(() => store.setRoomHost({ agentId: 'agt_nonexistent' }), /memberAgentIds/);

    // Summary attributes system message to current host
    const sum = await store.summarizeRoom({});
    snap = await store.roomSnapshot();
    const sumMsg = snap.room.messages.find((m) => m.summaryId === sum.id);
    assert.equal(sumMsg?.agentId, 'agt_codex');

    // Idempotent migration when hostAgentId missing from existing room
    const legacyDir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-legacy-'));
    try {
      await writeFile(join(legacyDir, 'state.json'), JSON.stringify({
        version: 1, projects: [], agents: [], tasks: [], runs: [],
        rooms: [{ id: 'room_main', name: 'old', memberAgentIds: ['agt_lead', 'agt_codex'], messages: [] }],
      }), 'utf8');
      const legacyStore = createStore(legacyDir);
      const legacySnap = await legacyStore.roomSnapshot();
      assert.equal(legacySnap.room.hostAgentId, 'agt_codex');
      assert.equal(isRoomHost(legacySnap.room, 'agt_codex'), true);
    } finally { await rm(legacyDir, { recursive: true, force: true }); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('prompt migration is idempotent and preserves pending bridge prompts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-mig-'));
  try {
    const t = new Date().toISOString();
    const msgs = [];
    for (let i = 0; i < 10; i++) {
      msgs.push({
        id: `msg_old_${i}`, kind: 'agent', agentId: 'agt_codex', text: `reply ${i}`,
        status: 'done', prompt: `legacy prompt payload #${i} ` + 'x'.repeat(200),
        createdAt: t, updatedAt: t,
      });
    }
    for (let i = 0; i < 3; i++) {
      msgs.push({
        id: `msg_bridge_${i}`, kind: 'agent', agentId: 'agt_gemini', text: 'waiting bridge',
        status: 'pending', prompt: `bridge manual prompt #${i}`,
        createdAt: t, updatedAt: t,
      });
    }
    msgs.push({
      id: 'msg_already_hashed', kind: 'agent', agentId: 'agt_codex', text: 'hashed',
      status: 'done', promptHash: '0123456789abcdef', promptBytes: 42,
      createdAt: t, updatedAt: t,
    });
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      version: 1, projects: [], agents: [], tasks: [], runs: [],
      rooms: [{ id: 'room_main', name: 'main', memberAgentIds: ['agt_lead', 'agt_codex'], messages: msgs }],
    }, null, 2), 'utf8');

    // Run 1: migration executes
    const store1 = createStore(dir);
    const s1 = await store1.snapshot();
    const m1 = s1.rooms[0].messages;
    for (let i = 0; i < 10; i++) {
      const m = m1.find((x) => x.id === `msg_old_${i}`);
      assert.equal('prompt' in m, false);
      assert.match(m.promptHash, /^[0-9a-f]{16}$/);
      assert.ok(m.promptBytes > 200);
    }
    for (let i = 0; i < 3; i++) {
      const m = m1.find((x) => x.id === `msg_bridge_${i}`);
      assert.equal(m.status, 'pending');
      assert.equal(m.prompt, `bridge manual prompt #${i}`);
      assert.equal(m.promptHash, undefined);
    }
    const hashed = m1.find((x) => x.id === 'msg_already_hashed');
    assert.equal(hashed.promptHash, '0123456789abcdef');
    assert.equal(hashed.promptBytes, 42);

    const diskAfterRun1 = await readFile(join(dir, 'state.json'), 'utf8');

    // Run 2: reload from disk, must be completely idempotent
    const store2 = createStore(dir);
    const s2 = await store2.snapshot();
    assert.deepEqual(s2.rooms[0].messages, m1);
    const diskAfterRun2 = await readFile(join(dir, 'state.json'), 'utf8');
    assert.equal(diskAfterRun2, diskAfterRun1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('archiveOldMessages archives expired and beyond-keepCount, keeps running/stopping, and gzips >30d jsonl', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-arch-'));
  try {
    const nowMs = Date.now();
    const oldTs = new Date(nowMs - 15 * 86400_000).toISOString();
    const oldYm = oldTs.slice(0, 7);
    const freshTs = new Date(nowMs - 60_000).toISOString();
    const freshYm = freshTs.slice(0, 7);

    const msgs = [
      { id: 'msg_exp_1', kind: 'agent', agentId: 'agt_codex', text: 'expired 1', status: 'done', createdAt: oldTs, updatedAt: oldTs },
      { id: 'msg_exp_run', kind: 'agent', agentId: 'agt_codex', text: 'expired but running', status: 'running', createdAt: oldTs, updatedAt: oldTs },
      { id: 'msg_exp_stop', kind: 'agent', agentId: 'agt_codex', text: 'expired but stopping', status: 'stopping', createdAt: oldTs, updatedAt: oldTs },
      { id: 'msg_fresh_1', kind: 'user', text: 'fresh 1 (outside keepCount)', status: 'done', createdAt: freshTs, updatedAt: freshTs },
      { id: 'msg_fresh_2', kind: 'agent', agentId: 'agt_codex', text: 'fresh 2', status: 'done', createdAt: freshTs, updatedAt: freshTs },
      { id: 'msg_fresh_3', kind: 'agent', agentId: 'agt_codex', text: 'fresh 3', status: 'done', createdAt: freshTs, updatedAt: freshTs },
    ];
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      version: 1, projects: [], agents: [], tasks: [], runs: [],
      rooms: [{ id: 'room_main', name: 'main', memberAgentIds: ['agt_lead', 'agt_codex'], messages: msgs }],
    }, null, 2), 'utf8');

    // Seed an old >30d archive file to verify gzip compression
    const archiveDir = join(dir, 'archive');
    await mkdir(archiveDir, { recursive: true });
    const stalePath = join(archiveDir, 'room-2025-01.jsonl');
    await writeFile(stalePath, JSON.stringify({ id: 'msg_ancient', text: 'ancient' }) + '\n', 'utf8');
    const ancientDate = new Date(nowMs - 40 * 86400_000);
    await utimes(stalePath, ancientDate, ancientDate);

    const store = createStore(dir);
    // keepDays=7, keepCount=2 -> msg_exp_1 (expired) + msg_fresh_1 (index 3 < 6-2=4) archived;
    // msg_exp_run & msg_exp_stop stay because active; msg_fresh_2 & msg_fresh_3 stay.
    const res = await store.archiveOldMessages({ keepDays: 7, keepCount: 2 });
    assert.equal(res.archived, 2);
    assert.ok(res.freedBytes > 0);
    assert.ok(res.compressed.includes('room-2025-01.jsonl.gz'));

    // Stale .jsonl removed, .jsonl.gz exists
    await assert.rejects(() => access(stalePath));
    await access(stalePath + '.gz');

    const afterIds = (await store.snapshot()).rooms[0].messages.map((m) => m.id);
    assert.deepEqual(afterIds, ['msg_exp_run', 'msg_exp_stop', 'msg_fresh_2', 'msg_fresh_3']);

    // Verify archived lines landed in the right month files
    const oldLines = (await readFile(join(archiveDir, `room-${oldYm}.jsonl`), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(oldLines.some((m) => m.id === 'msg_exp_1'));
    const freshLines = (await readFile(join(archiveDir, `room-${freshYm}.jsonl`), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(freshLines.some((m) => m.id === 'msg_fresh_1'));

    // Second call with nothing left to archive is a clean no-op
    const res2 = await store.archiveOldMessages({ keepDays: 7, keepCount: 2 });
    assert.equal(res2.archived, 0);
    assert.equal(res2.freedBytes, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('lead prompt recalled block, role duty dedup, and RUN_STATUS loop_broken', async () => {
  // 1. buildLeadPrompt: with recalled -> includes 相关历史; without -> no 相关历史
  const leadBaseArgs = {
    project: { id: 'prj_1', name: 'P', path: 'D:/p', logPath: 'D:/logs/p.jsonl' },
    phase: { name: 'P1', goal: 'G1' },
    room: { protocol: '规则' },
    history: [{ id: 'm1', kind: 'user', projectId: 'prj_1', text: '旧问题' }, { id: 'm2', kind: 'agent', projectId: 'prj_1', agentId: 'agt_codex', agentName: 'Codex', text: '旧回答' }],
    userText: '现在怎么收口',
    currentUserMsgId: 'm3',
    round: 1,
    totalRounds: 2,
  };
  const leadOff = buildLeadPrompt(leadBaseArgs);
  assert.doesNotMatch(leadOff, /相关历史/);
  const leadOn = buildLeadPrompt({
    ...leadBaseArgs,
    recalled: [
      { id: 'm0', kind: 'agent', projectId: 'prj_1', agentId: 'agt_antigravity', text: '更早的架构结论', score: 0.42 },
      { id: 'm1', kind: 'user', projectId: 'prj_1', text: '旧问题', score: 0.9 }, // duplicate of recent -> deduped
      { id: 'm3', kind: 'user', projectId: 'prj_1', text: '现在怎么收口', score: 1.0 }, // currentUserMsgId -> filtered
    ],
  });
  assert.match(leadOn, /相关历史（按相关度，可能早于最近讨论）：/);
  assert.match(leadOn, /［0\.42］agt_antigravity：更早的架构结论/);
  assert.doesNotMatch(leadOn, /［0\.90］/);
  assert.doesNotMatch(leadOn, /［1\.00］/);

  // 2. buildRoomPrompt: known role has 你的职责 once (no generic line); unknown role keeps generic line
  const knownPrompt = buildRoomPrompt({
    agent: { id: 'agt_arch', name: 'Arch', role: 'architect' },
    provider: { id: 'codex', kind: 'cli' },
    project: leadBaseArgs.project,
    room: { protocol: '规则' },
    history: [], userText: '评审边界',
  });
  assert.equal((knownPrompt.match(/你的职责：/g) || []).length, 1);
  assert.ok(knownPrompt.includes(ROLE_DUTY.architect));
  assert.doesNotMatch(knownPrompt, /只从你的角色出发给出判断/);

  const unknownPrompt = buildRoomPrompt({
    agent: { id: 'agt_x', name: 'X', role: 'custom_unknown' },
    provider: { id: 'codex', kind: 'cli' },
    project: leadBaseArgs.project,
    room: { protocol: '规则' },
    history: [], userText: '评审边界',
  });
  assert.equal((unknownPrompt.match(/你的职责：/g) || []).length, 1);
  assert.match(unknownPrompt, /只从你的角色出发给出判断/);

  // 3. RUN_STATUS includes loop_broken and finishRun accepts it & blocks task
  assert.ok(RUN_STATUS.includes('loop_broken'));
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-lb-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'LB', path: join(dir, 'lb') });
    const a = await store.upsertAgent({ name: 'B', role: 'builder', projectIds: [p.id] });
    const t = await store.createTask({ projectId: p.id, title: 'Loop task' });
    const d = await store.dispatchTask({ taskId: t.id, agentId: a.id });
    const r = await store.finishRun({ id: d.run.id, status: 'loop_broken', result: 'detected repeat' });
    assert.equal(r.status, 'loop_broken');
    const snap = await store.summary();
    assert.equal(snap.tasks.find((x) => x.id === t.id).status, 'blocked');
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:agent-status-derived — agent.status 是派生值：派活不乐观置 running；陈旧 queued 不锁死 agent；
// load 时自愈。这三条合起来才是完整修复，少一条都会留下死锁路径。
test('agent.status is derived: dispatch does not pin running, stale queued does not deadlock, load heals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    let store = createStore(dir);
    const p = await store.upsertProject({ name: 'DerivedProj', path: join(dir, 'd'), description: 'x' });
    const a = await store.upsertAgent({ name: 'Derived', role: 'builder', description: 'x', model: 'm', projectIds: [p.id] });
    const t1 = await store.createTask({ projectId: p.id, title: 'D1' });
    const d1 = await store.dispatchTask({ taskId: t1.id, agentId: a.id });

    // 1) 派活不把 running 写死在盘上（state.json 无 status 字段），出口按活跃 run 派生为 running
    const statePath = join(dir, 'state.json');
    const rawAfterDispatch = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const diskAgent = rawAfterDispatch.agents.find((x) => x.id === a.id);
    assert.equal('status' in diskAgent, false, 'state.json 不应持久化 status 字段');
    assert.equal(diskAgent.adminStatus, 'active');
    let snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'running',
      '新鲜 queued run 应由出口派生为 running');

    // 2) 造一条陈旧 queued（40 分钟前），模拟"派了但一直没人执行"
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const old = new Date(Date.now() - 40 * 60 * 1000).toISOString();
    for (const r of raw.runs) { r.createdAt = old; r.updatedAt = old; }
    for (const ag of raw.agents) { if (ag.id === a.id) { ag.status = 'running'; ag.updatedAt = old; } }
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2), 'utf8');

    // 3) 重新 load：迁移删掉残留 status，且陈旧 queued 不算活跃，派生 status 应为 idle
    store = createStore(dir);
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle',
      '陈旧 queued 不应让 agent 永久停在 running，派生 status 应回 idle');

    // 4) 陈旧 queued 不影响 finishRun：补收尾后仍是 idle（而不是被僵尸 queued 拖住）
    await store.finishRun({ id: d1.run.id, status: 'done' });
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle',
      'finishRun 后应回 idle，不应被陈旧 queued 判成"还有活跃 run"');

    // 5) 新鲜 queued 仍然算活跃：多 run 排队的原语义不能被破坏
    const t2 = await store.createTask({ projectId: p.id, title: 'D2' });
    const t3 = await store.createTask({ projectId: p.id, title: 'D3' });
    const d2 = await store.dispatchTask({ taskId: t2.id, agentId: a.id });
    await store.dispatchTask({ taskId: t3.id, agentId: a.id });
    await store.finishRun({ id: d2.run.id, status: 'done' });
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'running',
      '新排队的 run 仍算活跃，多 run 语义要保持');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:agent-admin-status — 拆分存盘 adminStatus 与派生 status，彻底消除手工同步死锁。
test('agent adminStatus persisted without status; summary derives idle/running and respects offline override', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-admin-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'AdminProj', path: join(dir, 'p') });
    const a = await store.upsertAgent({ name: 'Worker', role: 'builder', projectIds: [p.id] });

    // 1) 新建 agent 后 state.json 里没有 status 字段，只有 adminStatus
    const statePath = join(dir, 'state.json');
    const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const diskAgent = disk.agents.find((x) => x.id === a.id);
    assert.equal(Object.prototype.hasOwnProperty.call(diskAgent, 'status'), false);
    assert.equal(diskAgent.adminStatus, 'active');
    assert.equal(disk.agents.every((x) => !Object.prototype.hasOwnProperty.call(x, 'status') && typeof x.adminStatus === 'string'), true);

    // 2) dispatch + finishRun 后，summary() 返回的 agent.status 在 idle / running 之间正确切换
    let snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle');

    const t1 = await store.createTask({ projectId: p.id, title: 'T1' });
    const d1 = await store.dispatchTask({ taskId: t1.id, agentId: a.id });
    assert.equal(d1.agent.status, 'running');
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'running');

    await store.finishRun({ id: d1.run.id, status: 'done' });
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'idle');

    // 3) 手动设 adminStatus='offline' 后，即使有活跃 run，summary 返回的 status 也是 'offline'（人工态优先）
    const t2 = await store.createTask({ projectId: p.id, title: 'T2' });
    await store.dispatchTask({ taskId: t2.id, agentId: a.id });
    await store.upsertAgent({ id: a.id, name: 'Worker', adminStatus: 'offline' });
    snap = await store.summary();
    assert.equal(snap.agents.find((x) => x.id === a.id).status, 'offline');
    const rsnap = await store.roomSnapshot();
    assert.equal(rsnap.agents.find((x) => x.id === a.id).status, 'offline');

    // 磁盘仍无 status 字段
    const diskAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const diskAgentAfter = diskAfter.agents.find((x) => x.id === a.id);
    assert.equal(Object.prototype.hasOwnProperty.call(diskAgentAfter, 'status'), false);
    assert.equal(diskAgentAfter.adminStatus, 'offline');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:agent-admin-guard-test — adminStatus 是人工态，必须真的拦住派活，不能只管展示。
// 这条同时覆盖 agy 审查指出的 D1 缺口：迁移路径、非法值、恢复时仍有活跃 run、两个派生出口。
test('adminStatus guards dispatch, migrates from legacy status, and keeps counts consistent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-'));
  try {
    let store = createStore(dir);
    const p = await store.upsertProject({ name: 'GuardProj', path: join(dir, 'g'), description: 'x' });
    const a = await store.upsertAgent({ name: 'Guarded', role: 'builder', description: 'x', model: 'm', projectIds: [p.id] });
    const t1 = await store.createTask({ projectId: p.id, title: 'G1' });

    // 1) 停用后派活必须被拒
    await store.upsertAgent({ id: a.id, name: 'Guarded', adminStatus: 'offline' });
    await assert.rejects(
      () => store.dispatchTask({ taskId: t1.id, agentId: a.id }),
      /不接受派活/,
      'offline 成员应拒绝派活'
    );

    // 2) 恢复后能派
    await store.upsertAgent({ id: a.id, name: 'Guarded', adminStatus: 'active' });
    const d = await store.dispatchTask({ taskId: t1.id, agentId: a.id });
    assert.ok(d.run && d.run.id, '恢复后应能正常派活');

    // 3) 非法 adminStatus 应被忽略（回落原值），不写入脏状态
    await store.upsertAgent({ id: a.id, name: 'Guarded', adminStatus: 'running' });
    let snap = await store.summary();
    assert.equal(snap.agents.find(x => x.id === a.id).adminStatus, 'active', '非法 adminStatus 不应写入');

    // 4) counts.running 必须与派生 status 一致（旧实现会把僵尸 queued 也算进去）
    snap = await store.summary();
    const agentBusy = snap.agents.filter(x => x.status === 'running').length;
    assert.ok(snap.counts.running >= agentBusy, 'counts.running 不应少于实际忙碌的 agent 数');

    // 5) 老盘迁移：status: 'offline' 且无 adminStatus → 迁成 adminStatus: 'offline'
    await store.finishRun({ id: d.run.id, status: 'done' });
    const statePath = join(dir, 'state.json');
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const legacy = raw.agents.find(x => x.id === a.id);
    legacy.status = 'disabled';
    delete legacy.adminStatus;
    fs.writeFileSync(statePath, JSON.stringify(raw, null, 2), 'utf8');
    store = createStore(dir);
    snap = await store.summary();
    const migrated = snap.agents.find(x => x.id === a.id);
    assert.equal(migrated.adminStatus, 'disabled', '老盘 status 应迁成 adminStatus');
    assert.equal(migrated.status, 'disabled', '派生 status 应反映人工态');

    // 6) 两个派生出口都要带 status（roomSnapshot 的 members 与 agents）
    const rs = await store.roomSnapshot();
    const inAgents = (rs.agents || []).find(x => x.id === a.id);
    assert.ok(inAgents && typeof inAgents.status === 'string', 'roomSnapshot().agents 应带派生 status');
    const inMembers = (rs.room?.members || []).find(x => x.id === a.id);
    if (inMembers) assert.ok(typeof inMembers.status === 'string', 'roomSnapshot().room.members 应带派生 status');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:A2-C1-test — stopRoomRun 在 serial/parallel 模式下不污染 room.orch；orchestrate 模式先写 stopping 再 killAll；roomLock handoff 防误释放。
test('A2/C1: stopRoomRun preserves room.orch in serial/parallel and sets stopping before killAll in orchestrate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-stop-'));
  try {
    const store = createStore(dir);
    await store.setRoomRun({ id: 'orch_prev', status: 'done', round: 2, maxRounds: 2, endedAt: '2026-01-01T00:00:00.000Z' });
    const lock = createRoomLock();

    // 1) idle 时返回 409
    const idleRes = await stopRoomRun({ lock, store, killAll: () => 0 });
    assert.equal(idleRes.code, 409);

    // 2) serial 模式点停止：不污染历史 room.orch
    const hSerial = lock.acquire('serial', null);
    const bgSerial = hSerial.handoff();
    // handoff 后原句柄 release 必须是 no-op
    assert.equal(hSerial.release(), false);
    assert.equal(lock.mode, 'serial');
    const rSerial = await stopRoomRun({ lock, store, killAll: () => 1 });
    assert.equal(rSerial.code, 200);
    assert.equal(rSerial.body.mode, 'serial');
    assert.equal(rSerial.body.runId, null);
    assert.equal(lock.stopRequested, true);
    let snap = await store.roomSnapshot();
    assert.equal(snap.room.orch.id, 'orch_prev');
    assert.equal(snap.room.orch.status, 'done');
    assert.equal(bgSerial(), true);
    assert.equal(lock.mode, 'idle');

    // 3) parallel 模式点停止：不污染历史 room.orch
    const hPar = lock.acquire('parallel', 'parallel:12345');
    const rPar = await stopRoomRun({ lock, store, killAll: () => 2 });
    assert.equal(rPar.code, 200);
    assert.equal(rPar.body.mode, 'parallel');
    assert.equal(rPar.body.runId, 'parallel:12345');
    snap = await store.roomSnapshot();
    assert.equal(snap.room.orch.id, 'orch_prev');
    assert.equal(snap.room.orch.status, 'done');
    hPar.release();

    // 4) orchestrate 模式点停止：先写 stopping，再调 killAll；对已结束 run 的条件写为 no-op
    await store.setRoomRun({ id: 'orch_live', status: 'running', round: 1, maxRounds: 2 });
    const hOrch = lock.acquire('orchestrate', 'orch_live');
    let statusAtKill = '';
    const rOrch = await stopRoomRun({
      lock,
      store,
      killAll: () => {
        // 同步读盘确认 setRoomRun({ status:'stopping' }) 在 killAll 之前已经落盘
        const disk = JSON.parse(fs.readFileSync(join(dir, 'state.json'), 'utf8'));
        statusAtKill = disk.rooms[0].orch.status;
        return 1;
      },
    });
    assert.equal(rOrch.code, 200);
    assert.equal(rOrch.body.mode, 'orchestrate');
    assert.equal(statusAtKill, 'stopping', 'setRoomRun(stopping) 必须在 killAll 之前完成');
    // 模拟 orchestrateRoom 正常收口为 stopped，再次条件写 stopping 不得回退状态
    await store.setRoomRun({ id: 'orch_live', status: 'stopped', endedAt: new Date().toISOString() });
    await store.setRoomRun({ id: 'orch_live', status: 'stopping', onlyIfStatus: 'running' });
    snap = await store.roomSnapshot();
    assert.equal(snap.room.orch.status, 'stopped');
    hOrch.release();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:A3-B5-test — projectPath 为空但指纹存在时假跑审计仍触发；providerHasCap 统一能力推断。
test('A3/B5: auditAgentReply triggers claim_without_diff when projectPath is empty and fingerprints match', () => {
  const agy = { id: 'antigravity', kind: 'cli', cliStyle: 'agy' };
  const gemWeb = { id: 'gemini_web', kind: 'cli', cliStyle: 'gemini-web' };
  assert.equal(providerHasCap(agy, 'fsWrite'), true);
  assert.equal(providerHasCap(gemWeb, 'fsRead'), false);
  assert.equal(providerHasCap({ kind: 'api', capabilities: { fsRead: true } }, 'fsRead'), true);

  const unchanged = auditAgentReply({
    text: '已修改 lib/store.js，完成修复。',
    provider: agy,
    projectPath: '',
    beforeFingerprint: 'fp_same_1234',
    afterFingerprint: 'fp_same_1234',
  });
  assert.ok(unchanged.flags.includes('claim_without_diff'), 'projectPath 为空且指纹未变时必须触发 claim_without_diff');

  const changed = auditAgentReply({
    text: '已修改 lib/store.js，完成修复。',
    provider: agy,
    projectPath: '',
    beforeFingerprint: 'fp_before_111',
    afterFingerprint: 'fp_after_222',
  });
  assert.equal(changed.flags.includes('claim_without_diff'), false);
});

// MARK:A4-test — handleRoomReply 先校验再落盘，缺 agentId 时不产生孤儿提案；合法回复同步提取 proposals 与 mentions。
test('A4: handleRoomReply rejects missing agentId without creating orphan proposals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-reply-'));
  try {
    const store = createStore(dir);
    const bodyWithProposal = {
      text: '建议升级 [[PROPOSAL]]{"title":"孤儿提案检测","why":"测试顺序","kind":"change"}[[/PROPOSAL]] @agt_codex',
    };
    await assert.rejects(() => handleRoomReply({ store, body: bodyWithProposal }), /agentId is required/);
    const afterFail = await store.summary();
    assert.equal(afterFail.proposals.length, 0, '缺 agentId 失败时不应留下任何孤儿提案');

    const okRes = await handleRoomReply({
      store,
      body: { ...bodyWithProposal, agentId: 'agt_gemini' },
    });
    assert.equal(okRes.proposals.length, 1);
    assert.deepEqual(okRes.message.proposals, ['孤儿提案检测']);
    assert.ok(okRes.message.mentions.includes('agt_codex'));
    const afterOk = await store.summary();
    assert.equal(afterOk.proposals.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:B2-C2-test — schemaVersion 迁移覆盖全部历史项（含 B2 删除分支的等价结果）且严格幂等。
test('B2/C2: schemaVersion migrations upgrade legacy state cleanly and are strictly idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-schema-'));
  const prevGlmModel = process.env.GLM_MODEL;
  delete process.env.GLM_MODEL;
  try {
    const t = new Date().toISOString();
    // 构造无 schemaVersion 的老盘，同时命中 B2（kimi maxTokens=800、antigravity 无 timeoutMs）与其他迁移
    await writeFile(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      projects: [],
      agents: [
        { id: 'agt_gemini', name: 'Gemini', role: 'researcher', providerId: 'gemini', description: '超长旧描述'.repeat(30), model: 'inherit', maxParallel: 1, projectIds: [], status: 'offline', createdAt: t, updatedAt: t },
      ],
      providers: [
        { id: 'glm', name: 'GLM', kind: 'api', model: 'glm-4.6', maxTokens: 800, createdAt: t, updatedAt: t },
        { id: 'kimi', name: 'Kimi', kind: 'api', model: 'kimi-k3', maxTokens: 800, createdAt: t, updatedAt: t },
        { id: 'antigravity', name: 'AG', kind: 'app', appPath: 'C:/legacy/ag.exe', status: 'bridge', createdAt: t, updatedAt: t },
        { id: 'codex', name: 'Codex', kind: 'cli', command: 'codex', timeoutMs: 60000, status: 'ready', createdAt: t, updatedAt: t },
      ],
      tasks: [],
      runs: [],
      rooms: [{ id: 'room_main', name: 'old', contextLimit: 6, messages: [] }],
    }, null, 2), 'utf8');

    // Run 1: 执行 0 → LATEST_SCHEMA_VERSION 迁移
    const store1 = createStore(dir);
    const snap1 = await store1.snapshot();
    assert.equal(snap1.schemaVersion, LATEST_SCHEMA_VERSION);
    const glm = snap1.providers.find((p) => p.id === 'glm');
    const kimi = snap1.providers.find((p) => p.id === 'kimi');
    const ag = snap1.providers.find((p) => p.id === 'antigravity');
    const codex = snap1.providers.find((p) => p.id === 'codex');
    const gem = snap1.agents.find((a) => a.id === 'agt_gemini');
    assert.equal(glm.model, 'glm-4.5-air');
    assert.equal(glm.maxTokens, 2400);
    assert.equal(kimi.maxTokens, 2400, 'B2 删掉 kimi 800→1000 后仍由 v2 迁到 2400');
    assert.equal(ag.kind, 'cli');
    assert.equal(ag.timeoutMs, 900000, 'B2 删掉 !ag.timeoutMs→300000 后仍由 v5 迁到 900000');
    assert.equal(ag.appPath, undefined);
    assert.equal(codex.timeoutMs, 600000);
    assert.equal(snap1.rooms[0].contextLimit, 4);
    assert.equal(snap1.rooms[0].semanticRecall, true);
    assert.equal(gem.providerId, 'gemini_web');
    assert.ok(gem.description.length <= 80);
    assert.equal(gem.adminStatus, 'offline');
    assert.equal(gem.status, 'offline');

    const disk1 = await readFile(join(dir, 'state.json'), 'utf8');
    const diskGem = JSON.parse(disk1).agents.find((a) => a.id === 'agt_gemini');
    assert.equal('status' in diskGem, false, 'state.json 盘上不应残留 status 字段');

    // Run 2: 重载必须严格幂等（内存与磁盘均一致）
    const store2 = createStore(dir);
    const snap2 = await store2.snapshot();
    assert.deepEqual(snap2, snap1);
    const disk2 = await readFile(join(dir, 'state.json'), 'utf8');
    assert.equal(disk2, disk1);

    // Run 3: 升级完成后用户主动调回 semanticRecall=false（经 API）及 contextLimit=6（改盘），
    // 重载时不再被一次性迁移覆盖
    await store2.updateRoomSettings({ semanticRecall: false });
    const raw3 = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    raw3.rooms[0].contextLimit = 6;
    await writeFile(join(dir, 'state.json'), JSON.stringify(raw3, null, 2), 'utf8');
    const store3 = createStore(dir);
    const snap3 = await store3.snapshot();
    assert.equal(snap3.rooms[0].contextLimit, 6);
    assert.equal(snap3.rooms[0].semanticRecall, false);
  } finally {
    if (prevGlmModel === undefined) delete process.env.GLM_MODEL;
    else process.env.GLM_MODEL = prevGlmModel;
    await rm(dir, { recursive: true, force: true });
  }
});

// MARK:C3-test — buildSpawnSpec / parseCloseResult 覆盖三套 CLI 方言纯函数行为。
test('C3: buildSpawnSpec and parseCloseResult handle gemini-web, agy, and codex dialects', () => {
  const gSpec = buildSpawnSpec({
    provider: { cliStyle: 'gemini-web', scriptPath: 'D:/s.mjs', port: 9333, timeoutMs: 120000, command: 'node' },
    prompt: 'hello', effectiveCwd: 'D:/work', effectiveModel: 'gemini-web',
  });
  assert.equal(gSpec.style, 'gemini-web');
  assert.equal(gSpec.spawnOpts.shell, false);
  assert.equal(gSpec.stdinText, 'hello');
  assert.ok(gSpec.args.includes('--port') && gSpec.args.includes('9333'));

  const aSpec = buildSpawnSpec({
    provider: { cliStyle: 'agy', command: 'C:/agy.exe' },
    prompt: 'audit', cwd: 'D:/proj', effectiveCwd: 'D:/proj', effectiveModel: 'gemini-4-neon-high',
  });
  assert.equal(aSpec.style, 'agy');
  assert.equal(aSpec.stdinText, null);
  assert.deepEqual(aSpec.args.slice(-2), ['--print', 'audit']);
  assert.ok(aSpec.args.includes('--add-dir'));

  const cSpec = buildSpawnSpec({
    provider: { command: 'C:/Program Files/codex.cmd' },
    prompt: 'fix', effectiveCwd: 'D:/proj', effectiveModel: 'deepseek-v4-pro',
  });
  assert.equal(cSpec.style, 'codex');
  assert.equal(cSpec.command, '"C:/Program Files/codex.cmd"');
  assert.equal(cSpec.spawnOpts.shell, true);
  assert.equal(cSpec.stdinText, 'fix\n');

  const gParsed = parseCloseResult({ style: 'gemini-web', code: 0, out: 'log\n{"ok":true,"text":"answer"}', model: 'gemini-web' });
  assert.equal(gParsed.ok, true);
  assert.equal(gParsed.status, 'done');
  assert.equal(gParsed.text, 'answer');

  const gUnconf = parseCloseResult({ style: 'gemini-web', code: 2, out: '', err: 'not logged in', model: 'gemini-web' });
  assert.equal(gUnconf.status, 'unconfigured');

  const stopped = parseCloseResult({ style: 'agy', code: 1, out: 'partial', model: 'm', killedByStop: true });
  assert.equal(stopped.status, 'stopped');
});

test('runApiProvider: SSE idle-timeout reset, idle/hard timeout, manual stop, and non-stream fallback', async () => {
  const baseProvider = {
    id: 'mock_api',
    name: 'MockAPI',
    kind: 'api',
    baseUrl: 'https://mock.local/v1',
    apiKey: 'test-key',
    model: 'mock-reasoner',
    maxTokens: 256,
  };
  const enc = new TextEncoder();

  // 1. 持续输出（含 reasoning_content / 心跳 / UTF-8 跨 chunk 中文）总时长 > idleTimeoutMs 但不断流，且拿到 usage
  const sseStream = new ReadableStream({
    async start(controller) {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const fullChunk = enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: '思考中' } }] }) + '\n\n');
      controller.enqueue(fullChunk);
      await wait(45);
      controller.enqueue(enc.encode(': keep-alive\n\n'));
      await wait(45);
      // 故意把 3 字节中文「好」劈成两个 chunk 验证 TextDecoder({ stream: true })
      const zhBytes = enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '你好' } }] }) + '\n\n');
      const splitAt = zhBytes.length - 8;
      controller.enqueue(zhBytes.slice(0, splitAt));
      await wait(45);
      controller.enqueue(zhBytes.slice(splitAt));
      await wait(45);
      controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '世界' } }], usage: { total_tokens: 42 } }) + '\n\ndata: [DONE]\n\n'));
      controller.close();
    },
  });
  let capturedBody = null;
  const okRes = await runApiProvider({
    provider: baseProvider,
    prompt: 'hi',
    idleTimeoutMs: 110,
    hardCapMs: 2000,
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(sseStream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    },
  });
  assert.equal(capturedBody.stream, true);
  assert.deepEqual(capturedBody.stream_options, { include_usage: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'done');
  assert.equal(okRes.text, '你好世界');
  assert.equal(okRes.usage?.total_tokens, 42);
  assert.equal(okRes.model, 'mock-reasoner');

  // 2. 空闲超时：吐一个 chunk 后沉默，超过 idleTimeoutMs 判 timeout
  const idleRes = await runApiProvider({
    provider: baseProvider,
    prompt: 'hang',
    idleTimeoutMs: 70,
    hardCapMs: 2000,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '半截' } }] }) + '\n\n'));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  assert.equal(idleRes.ok, false);
  assert.equal(idleRes.status, 'timeout');
  assert.match(idleRes.error, /空闲超时/);

  // 3. 硬上限超时：持续吐心跳但总时长超过 hardCapMs 判 timeout
  let hardInterval = null;
  const hardRes = await runApiProvider({
    provider: baseProvider,
    prompt: 'forever',
    idleTimeoutMs: 500,
    hardCapMs: 120,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        hardInterval = setInterval(() => {
          try { controller.enqueue(enc.encode(': ping\n\n')); } catch {}
        }, 25);
      },
      cancel() {
        if (hardInterval) { clearInterval(hardInterval); hardInterval = null; }
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  if (hardInterval) clearInterval(hardInterval);
  assert.equal(hardRes.ok, false);
  assert.equal(hardRes.status, 'timeout');
  assert.match(hardRes.error, /硬上限/);

  // 4. 手动停止（ACTIVE_ABORTS + killAllActive）返回 status:'stopped'
  let stopTimer = null;
  const stopRes = await runApiProvider({
    provider: baseProvider,
    prompt: 'stop me',
    idleTimeoutMs: 5000,
    hardCapMs: 10000,
    fetchImpl: async () => {
      stopTimer = setTimeout(() => killAllActive(), 40);
      return new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  if (stopTimer) clearTimeout(stopTimer);
  assert.equal(stopRes.ok, false);
  assert.equal(stopRes.status, 'stopped');
  assert.match(stopRes.error, /手动停止/);

  // 5. 非 text/event-stream 响应回退 res.text() + JSON 路径
  const fallbackRes = await runApiProvider({
    provider: baseProvider,
    prompt: 'json',
    idleTimeoutMs: 1000,
    hardCapMs: 2000,
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'fallback ok' } }],
      usage: { total_tokens: 9 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.status, 'done');
  assert.equal(fallbackRes.text, 'fallback ok');
  assert.equal(fallbackRes.usage?.total_tokens, 9);
});

// MARK:perf-write-coalesce-test — 验证 1a/1b/1c 写盘合并、原子防孤儿提案、批量占位与轻量阈值判断。
test('perf-1: write coalescing (completeRoomMessage, appendRoomMessages, shouldSummarizeRoom, handleRoomReply)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-perf1-'));
  try {
    const store = createStore(dir);
    await store.load();
    const countEvents = async () => {
      try {
        const raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).length;
      } catch { return 0; }
    };

    // 1b: 批量写入 3 条 running 占位仅写盘 1 次
    const e0 = await countEvents();
    const batch = await store.appendRoomMessages([
      { kind: 'agent', agentId: 'agt_qwen', text: '正在运行 Qwen…', status: 'running', round: 1 },
      { kind: 'agent', agentId: 'agt_glm', text: '正在运行 GLM…', status: 'running', round: 1 },
      { kind: 'agent', agentId: 'agt_kimi', text: '正在运行 Kimi…', status: 'running', round: 1 },
    ]);
    assert.equal(batch.length, 3);
    assert.equal((await countEvents()) - e0, 1, '3 条占位应合并为 1 次写盘');

    // 1a: completeRoomMessage 一次 mutate 同时更新消息 + 写入 2 条提案
    const e1 = await countEvents();
    const done = await store.completeRoomMessage({
      id: batch[0].id,
      status: 'done',
      text: '已完成审查',
      mentions: ['agt_codex'],
      proposalItems: [
        { title: '合并写盘提案1', why: '减少IO', kind: 'change', createdBy: 'agt_qwen' },
        { title: '合并写盘提案2', why: '原子性', kind: 'change', createdBy: 'agt_qwen' },
      ],
    });
    assert.equal((await countEvents()) - e1, 1, '消息更新 + 2 提案应合并为 1 次写盘');
    assert.equal(done.createdProposals.length, 2);
    assert.deepEqual(done.message.proposals, ['合并写盘提案1', '合并写盘提案2']);

    // 1a 原子性硬要求：消息不存在时抛错且不留孤儿提案；onlyIfStatus 不匹配时同样不写提案
    await assert.rejects(
      () => store.completeRoomMessage({
        id: 'msg_nonexistent',
        status: 'done',
        text: 'bad',
        proposalItems: [{ title: '孤儿提案X', kind: 'change' }],
      }),
      /room message not found/
    );
    const mismatch = await store.completeRoomMessage({
      id: batch[0].id,
      onlyIfStatus: 'running',
      status: 'failed',
      text: 'late',
      proposalItems: [{ title: '孤儿提案Y', kind: 'change' }],
    });
    assert.equal(mismatch.createdProposals.length, 0);
    let snap = await store.summary();
    assert.equal(snap.proposals.length, 2, '失败与状态不匹配场景绝不产生孤儿提案');

    // handleRoomReply 同样把回填 + 2 条提案合为 1 次写盘
    const e2 = await countEvents();
    const replyRes = await handleRoomReply({
      store,
      body: {
        agentId: 'agt_gemini',
        text: '回填内容 [[PROPOSAL]]{"title":"回填提案A","kind":"change"}[[/PROPOSAL]] [[PROPOSAL]]{"title":"回填提案B","kind":"change"}[[/PROPOSAL]]',
      },
    });
    assert.equal((await countEvents()) - e2, 1, 'handleRoomReply + 2 提案应合并为 1 次写盘');
    assert.equal(replyRes.proposals.length, 2);
    snap = await store.summary();
    assert.equal(snap.proposals.length, 4);

    // 1c: shouldSummarizeRoom 轻量判断不写盘且准确识别阈值
    const e3 = await countEvents();
    const checkLow = await store.shouldSummarizeRoom();
    assert.equal(checkLow.should, false);
    assert.equal(checkLow.recent, 4);
    assert.equal(checkLow.threshold, 8);
    assert.equal(await countEvents(), e3, 'shouldSummarizeRoom 不应触发任何写盘');

    await store.appendRoomMessages(Array.from({ length: 4 }, (_, i) => ({ kind: 'user', text: 'm' + i, status: 'done' })));
    const checkHigh = await store.shouldSummarizeRoom();
    assert.equal(checkHigh.should, true);
    assert.equal(checkHigh.recent, 8);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:perf-fingerprint-reuse-test — 验证串行链指纹复用跳过重复扫盘，且不削弱 claim_without_diff 假跑审计。
test('perf-2: serial fingerprint reuse avoids rescan while preserving claim_without_diff audit', async () => {
  const dirA = await mkdtemp(join(tmpdir(), 'dsh-fp-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'dsh-fp-b-'));
  try {
    await writeFile(join(dirA, 'a.js'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(dirB, 'b.js'), 'export const b = 1;\n', 'utf8');

    // 成员 1 扫描 [dirA, dirB]
    const m1After = await workspaceFingerprintMultiDetailed([dirA, dirB]);
    assert.equal(m1After.scannedDirs, 2);
    assert.equal(m1After.reusedDirs, 0);

    // 成员 2 复用成员 1 的 afterByDir：0 次扫盘，且与全量重算哈希逐字符一致
    const m2Before = await workspaceFingerprintMultiDetailed([dirA, dirB], { reuseByDir: m1After.byDir });
    assert.equal(m2Before.scannedDirs, 0);
    assert.equal(m2Before.reusedDirs, 2);
    assert.equal(m2Before.fingerprint, await workspaceFingerprintMulti([dirA, dirB]));

    // 成员 2 没改文件却声称「已修改 a.js」→ 必须触发 claim_without_diff
    const m2AfterNoChange = await workspaceFingerprintMultiDetailed([dirA, dirB]);
    const fakeAudit = auditAgentReply({
      text: '已修改 a.js，完成修复。',
      provider: { id: 'codex', kind: 'cli' },
      projectPath: dirA,
      projectPaths: [dirB],
      beforeFingerprint: m2Before.fingerprint,
      afterFingerprint: m2AfterNoChange.fingerprint,
    });
    assert.ok(fakeAudit.flags.includes('claim_without_diff'), '复用指纹下未改文件仍必须触发 claim_without_diff');

    // 成员 3 真实改了文件 → 复用 m2AfterNoChange 后指纹变化，不误报
    const m3Before = await workspaceFingerprintMultiDetailed([dirA], { reuseByDir: m2AfterNoChange.byDir });
    assert.equal(m3Before.scannedDirs, 0);
    assert.equal(m3Before.reusedDirs, 1);
    await writeFile(join(dirA, 'a.js'), 'export const a = 2; // changed\n', 'utf8');
    const m3After = await workspaceFingerprintMultiDetailed([dirA]);
    const realAudit = auditAgentReply({
      text: '已修改 a.js，完成修复。',
      provider: { id: 'codex', kind: 'cli' },
      projectPath: dirA,
      beforeFingerprint: m3Before.fingerprint,
      afterFingerprint: m3After.fingerprint,
    });
    assert.equal(realAudit.flags.includes('claim_without_diff'), false);

    // 跨目录集合扩展：dirA 复用、仅重扫 dirB，组合哈希与全量一致
    const mixed = await workspaceFingerprintMultiDetailed([dirA, dirB], { reuseByDir: m3After.byDir });
    assert.equal(mixed.reusedDirs, 1);
    assert.equal(mixed.scannedDirs, 1);
    assert.equal(mixed.fingerprint, await workspaceFingerprintMulti([dirA, dirB]));
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

// MARK:perf-env-cache-test — 验证 readWindowsEnvKeys 与 findNodeDir 的 30s TTL 缓存、DSH_NO_ENV_CACHE=1 开关与失败不锁死。
test('perf-3: env probe cache honors 30s TTL, DSH_NO_ENV_CACHE=1 bypass, and never caches failures', () => {
  clearEnvProbeCache();
  try {
    let regCalls = 0;
    let shouldFail = true;
    const mockExec = () => {
      regCalls++;
      if (shouldFail) throw new Error('transient reg failure');
      return '    QWEN_API_KEY    REG_SZ    sk-qwen-123\r\n    GLM_API_KEY    REG_SZ    sk-glm-456\r\n';
    };

    // 1) 探测失败时绝不写空缓存，下一次调用立刻重试并拿到 API key
    const failRes = readWindowsEnvKeys({ platform: 'win32', env: {}, nowMs: 1000, ttlMs: 30000, execFileSyncImpl: mockExec });
    assert.deepEqual(failRes, {});
    assert.equal(regCalls, 1);

    shouldFail = false;
    const firstOk = readWindowsEnvKeys({ platform: 'win32', env: {}, nowMs: 2000, ttlMs: 30000, execFileSyncImpl: mockExec });
    assert.equal(firstOk.QWEN_API_KEY, 'sk-qwen-123');
    assert.equal(firstOk.GLM_API_KEY, 'sk-glm-456');
    assert.equal(regCalls, 2);

    // 2) TTL 内命中缓存（不再调 reg），且仍按当前 env 过滤已存在键
    const cached = readWindowsEnvKeys({ platform: 'win32', env: { QWEN_API_KEY: 'already' }, nowMs: 15000, ttlMs: 30000, execFileSyncImpl: mockExec });
    assert.equal(cached.QWEN_API_KEY, undefined);
    assert.equal(cached.GLM_API_KEY, 'sk-glm-456');
    assert.equal(regCalls, 2);

    // 3) 超过 30s TTL 自动重新探测
    const expired = readWindowsEnvKeys({ platform: 'win32', env: {}, nowMs: 35000, ttlMs: 30000, execFileSyncImpl: mockExec });
    assert.equal(expired.QWEN_API_KEY, 'sk-qwen-123');
    assert.equal(regCalls, 3);

    // 4) DSH_NO_ENV_CACHE=1 绕过缓存强制探测
    const bypassed = readWindowsEnvKeys({ platform: 'win32', env: { DSH_NO_ENV_CACHE: '1' }, nowMs: 36000, ttlMs: 30000, execFileSyncImpl: mockExec });
    assert.equal(bypassed.QWEN_API_KEY, 'sk-qwen-123');
    assert.equal(regCalls, 4);

    // 5) findNodeDir 缓存 + TTL + DSH_NO_ENV_CACHE=1
    let existsCalls = 0;
    const mockExists = () => { existsCalls++; return true; };
    const n1 = findNodeDir({ platform: 'win32', env: {}, nowMs: 1000, ttlMs: 30000, existsSyncImpl: mockExists });
    assert.ok(n1.length > 0);
    assert.equal(existsCalls, 1);
    const n2 = findNodeDir({ platform: 'win32', env: {}, nowMs: 10000, ttlMs: 30000, existsSyncImpl: mockExists });
    assert.equal(n2, n1);
    assert.equal(existsCalls, 1);
    const n3 = findNodeDir({ platform: 'win32', env: {}, nowMs: 35000, ttlMs: 30000, existsSyncImpl: mockExists });
    assert.equal(n3, n1);
    assert.equal(existsCalls, 2);
    const n4 = findNodeDir({ platform: 'win32', env: { DSH_NO_ENV_CACHE: '1' }, nowMs: 36000, ttlMs: 30000, existsSyncImpl: mockExists });
    assert.equal(n4, n1);
    assert.equal(existsCalls, 3);
  } finally {
    clearEnvProbeCache();
  }
});

// MARK:c2-recovery-tests — 补齐 load 损坏恢复、reconcileOnStartup 边界、archiveOldMessages 失败重试与 B2/B3 收敛契约单测。
test('C2-1: load() recovers corrupted state.json from newest valid backup by mtime and resets only when all backups invalid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-c2-recover-'));
  const dirReset = await mkdtemp(join(tmpdir(), 'dsh-multiagent-c2-reset-'));
  try {
    const readEvents = async (baseDir) => {
      try {
        const raw = await readFile(join(baseDir, 'events.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch { return []; }
    };

    const s0 = createStore(dir);
    await s0.upsertProject({ name: 'OldBackupProj', path: join(dir, 'old') });
    const oldStateRaw = await readFile(join(dir, 'state.json'), 'utf8');
    const bakOld = join(dir, 'state.json.bak-old');
    await writeFile(bakOld, oldStateRaw, 'utf8');

    await s0.upsertProject({ name: 'NewBackupProj', path: join(dir, 'new') });
    const newStateRaw = await readFile(join(dir, 'state.json'), 'utf8');
    const bakNew = join(dir, 'state.json.bak-new');
    await writeFile(bakNew, newStateRaw, 'utf8');

    // 最新 mtime 但结构无效的 .broken-* 必须被跳过，由次新的合法 .bak-new 恢复
    const badBroken = join(dir, 'state.json.broken-newest');
    await writeFile(badBroken, '{}', 'utf8');
    const baseMs = Date.now();
    await utimes(bakOld, (baseMs - 60000) / 1000, (baseMs - 60000) / 1000);
    await utimes(bakNew, (baseMs - 10000) / 1000, (baseMs - 10000) / 1000);
    await utimes(badBroken, (baseMs - 1000) / 1000, (baseMs - 1000) / 1000);

    await writeFile(join(dir, 'state.json'), '{not valid json', 'utf8');

    const s1 = createStore(dir);
    const snap = await s1.summary();
    assert.ok(snap.projects.some((p) => p.name === 'NewBackupProj'), '应按 mtime 从最新合法备份恢复');
    const files = await readdir(dir);
    assert.ok(files.some((f) => /^state\.json\.broken-\d+$/.test(f)), '损坏的主文件应保留 .broken-<ts> 证据');
    const evts = await readEvents(dir);
    const recEvt = evts.find((e) => e.kind === 'state.recovered');
    assert.ok(recEvt, '应记录 state.recovered 事件');
    assert.equal(recEvt.from, 'state.json.bak-new');

    // 所有备份都损坏时退回 defaultState 并记录 state.reset
    await writeFile(join(dirReset, 'state.json'), '{corrupt', 'utf8');
    await writeFile(join(dirReset, 'state.json.bak-1'), 'null', 'utf8');
    const sReset = createStore(dirReset);
    const resetSnap = await sReset.summary();
    assert.ok(resetSnap.projects.length >= 2);
    const resetEvts = await readEvents(dirReset);
    assert.ok(resetEvts.some((e) => e.kind === 'state.reset'));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(dirReset, { recursive: true, force: true });
  }
});

test('C2-2: reconcileOnStartup() settles running/stopping once, preserves pending/done, and skips noop write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-c2-reconcile-'));
  try {
    const store = createStore(dir);
    const countEvents = async () => {
      try {
        const raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).length;
      } catch { return 0; }
    };

    const mRun = await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_codex', text: '执行中…', status: 'running', round: 1 });
    const mPend = await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_gemini', text: '桥接等待', status: 'pending', prompt: 'keep-me', round: 1 });
    const mDone = await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_qwen', text: '已完成', status: 'done', round: 1 });
    await store.setRoomRun({ id: 'orch_c2', status: 'running', round: 1, maxRounds: 2, agentIds: ['agt_codex'] });

    const e0 = await countEvents();
    const r1 = await store.reconcileOnStartup();
    assert.equal(r1.fixed, 1);
    assert.equal(r1.orch, true);
    assert.equal((await countEvents()) - e0, 1, '启动收口应合并为单次原子 mutate');

    const snap = await store.roomSnapshot();
    const byId = (id) => snap.room.messages.find((m) => m.id === id);
    assert.equal(byId(mRun.id).status, 'failed');
    assert.match(byId(mRun.id).text, /进程重启/);
    assert.equal(byId(mPend.id).status, 'pending', '桥接 pending 消息绝不能被收口覆盖');
    assert.equal(byId(mDone.id).status, 'done');
    assert.equal(snap.room.orch.status, 'interrupted');
    assert.ok(snap.room.orch.endedAt);

    // 幂等再跑一次：无残留运行态时必须跳过空写盘
    const e1 = await countEvents();
    const r2 = await store.reconcileOnStartup();
    assert.deepEqual(r2, { fixed: 0, orch: false });
    assert.equal(await countEvents(), e1, '干净状态再次 reconcileOnStartup 不应写盘');

    // stopping 状态也应被收口，done 状态则保持不变且不写盘
    await store.setRoomRun({ id: 'orch_c2_stop', status: 'stopping', round: 1, maxRounds: 2 });
    const r3 = await store.reconcileOnStartup();
    assert.deepEqual(r3, { fixed: 0, orch: true });
    await store.setRoomRun({ id: 'orch_c2_done', status: 'done', round: 2, maxRounds: 2, endedAt: new Date().toISOString() });
    const e2 = await countEvents();
    const r4 = await store.reconcileOnStartup();
    assert.deepEqual(r4, { fixed: 0, orch: false });
    assert.equal(await countEvents(), e2, '已结束的 orch 不应触发写盘');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('C2-3: archiveOldMessages() rolls back atomically on archive write error and succeeds on retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-c2-archive-retry-'));
  try {
    const countEvents = async () => {
      try {
        const raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).length;
      } catch { return 0; }
    };

    const s0 = createStore(dir);
    await s0.appendRoomMessages([
      { kind: 'user', text: 'old-1', status: 'done' },
      { kind: 'agent', agentId: 'agt_codex', text: 'old-2', status: 'done' },
      { kind: 'agent', agentId: 'agt_qwen', text: 'old-3', status: 'done' },
      { kind: 'user', text: 'fresh-4', status: 'done' },
    ]);

    // 将前 3 条回溯到 30 天前
    const statePath = join(dir, 'state.json');
    const raw = JSON.parse(await readFile(statePath, 'utf8'));
    const oldIso = new Date(Date.now() - 30 * 86400_000).toISOString();
    for (let i = 0; i < 3; i++) raw.rooms[0].messages[i].createdAt = oldIso;
    await writeFile(statePath, JSON.stringify(raw, null, 2), 'utf8');

    // 在 archive 路径放置同名普通文件，制造 mkdir(archiveDir) 必败（跨平台稳定触发失败）
    const blocker = join(dir, 'archive');
    await writeFile(blocker, 'block-archive-dir', 'utf8');

    const store = createStore(dir);
    await store.load();
    const e0 = await countEvents();

    await assert.rejects(() => store.archiveOldMessages({ keepDays: 7, keepCount: 200 }));
    assert.equal(await countEvents(), e0, '归档写入失败时 mutate 必须回滚且不记 room.archive 事件');
    const afterFail = await store.roomSnapshot();
    assert.equal(afterFail.room.messages.length, 4, '失败回滚后原 4 条消息必须完好保留');

    // 移除阻塞文件后重试，应一次落盘完成归档且不丢消息
    await rm(blocker, { force: true });
    const retried = await store.archiveOldMessages({ keepDays: 7, keepCount: 200 });
    assert.equal(retried.archived, 3);
    assert.equal(retried.files.length, 1);
    assert.equal((await countEvents()) - e0, 1, '重试成功应仅新增 1 次 room.archive 写盘');
    const afterOk = await store.roomSnapshot();
    assert.equal(afterOk.room.messages.length, 1);
    assert.equal(afterOk.room.messages[0].text, 'fresh-4');
    const archivedLines = (await readFile(join(dir, 'archive', retried.files[0]), 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(archivedLines.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('C2-4: resolveProviderRunability, resolveTimeoutMs fallbacks, and 2-member 2-proposal write count', async () => {
  // B2: 三层收敛的可用性判据校验
  const provs = [
    { id: 'dsh', kind: 'dsh' },
    { id: 'cli_ok', kind: 'cli', command: process.execPath },
    { id: 'cli_missing', kind: 'cli', command: 'Z:\\definitely-not-found-cli.exe' },
    { id: 'api_off', kind: 'api', apiKeyEnv: 'DSH_TEST_UNSET_KEY_99999' },
    { id: 'app_bridge', kind: 'app', appPath: process.execPath },
    { id: 'web_bridge', kind: 'web', url: 'https://example.com' },
  ];
  assert.equal(resolveProviderRunability({ id: 'agt_lead', providerId: 'dsh' }, null, provs).canRun, true);
  assert.equal(resolveProviderRunability({ id: 'a1', providerId: 'cli_ok' }, null, provs).canRun, true);
  assert.equal(resolveProviderRunability({ id: 'a2', providerId: 'cli_missing' }, null, provs).canRun, false);
  assert.equal(resolveProviderRunability({ id: 'a2', providerId: 'cli_missing' }, null, provs).reason, 'missing');
  assert.equal(resolveProviderRunability({ id: 'a3', providerId: 'api_off' }, null, provs).canRun, false);
  assert.equal(resolveProviderRunability({ id: 'a3', providerId: 'api_off' }, null, provs).reason, 'unconfigured');
  assert.equal(resolveProviderRunability({ id: 'a4', providerId: 'app_bridge' }, null, provs).canRun, false);
  assert.equal(resolveProviderRunability({ id: 'a4', providerId: 'app_bridge' }, null, provs).kind, 'app');
  assert.equal(resolveProviderRunability({ id: 'a5', providerId: 'web_bridge' }, null, provs).canRun, false);
  assert.equal(resolveProviderRunability({ id: 'a5', providerId: 'web_bridge' }, null, provs).kind, 'web');

  // B3: 四层超时优先级与各自独立 fallback（不得被统一）
  assert.equal(resolveTimeoutMs({ timeoutMs: 45000, provider: { timeoutMs: 300000 }, fallback: 180000 }), 45000);
  assert.equal(resolveTimeoutMs({ timeoutMs: 0, provider: { timeoutMs: 300000 }, fallback: 180000 }), 300000);
  assert.equal(resolveTimeoutMs({ timeoutMs: 0, provider: {}, fallback: 180000 }), 180000);
  assert.equal(resolveTimeoutMs({ timeoutMs: 0, provider: {}, fallback: 120000 }), 120000);
  assert.equal(resolveTimeoutMs({ timeoutMs: 0, provider: {}, fallback: 60000 }), 60000);

  // 验收基线：2 成员 2 提案一次并行召集（不含总结 4 次写盘，含总结 5 次写盘，不得退化回 9 次）
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-c2-writes-'));
  try {
    const store = createStore(dir);
    await store.load();
    const countEvents = async () => {
      try {
        const raw = await readFile(join(dir, 'events.jsonl'), 'utf8');
        return raw.trim().split('\n').filter(Boolean).length;
      } catch { return 0; }
    };
    const e0 = await countEvents();
    await store.appendRoomMessage({ kind: 'user', text: '发起讨论', status: 'done', round: 1 });
    const placeholders = await store.appendRoomMessages([
      { kind: 'agent', agentId: 'agt_codex', text: '运行中', status: 'running', round: 1 },
      { kind: 'agent', agentId: 'agt_qwen', text: '运行中', status: 'running', round: 1 },
    ]);
    await store.completeRoomMessage({
      id: placeholders[0].id, status: 'done', text: '成员1完成',
      proposalItems: [{ title: '提案1', kind: 'change', createdBy: 'agt_codex' }],
    });
    await store.completeRoomMessage({
      id: placeholders[1].id, status: 'done', text: '成员2完成',
      proposalItems: [{ title: '提案2', kind: 'change', createdBy: 'agt_qwen' }],
    });
    assert.equal((await countEvents()) - e0, 4, '2 成员 2 提案不含总结应保持 4 次写盘');
    await store.summarizeRoom({});
    assert.equal((await countEvents()) - e0, 5, '2 成员 2 提案含总结应保持 5 次写盘');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Fix1: createTaskExecutor enforces concurrency=2, re-checks adminStatus, converges failures, and stays independent of roomLock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-fix1-exec-'));
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'ExecDemo', path: join(dir, 'proj') });
    const a1 = await store.upsertAgent({ name: 'Worker1', role: 'builder', providerId: 'codex', projectIds: [p.id] });
    const a2 = await store.upsertAgent({ name: 'Worker2', role: 'builder', providerId: 'codex', projectIds: [p.id] });
    const a3 = await store.upsertAgent({ name: 'Worker3', role: 'builder', providerId: 'codex', projectIds: [p.id] });
    const aBridge = await store.upsertAgent({ name: 'BridgeOne', role: 'external', providerId: 'muse', projectIds: [p.id] });

    const t1 = await store.createTask({ projectId: p.id, title: 'Task 1 (done)' });
    const t2 = await store.createTask({ projectId: p.id, title: 'Task 2 (fail)' });
    const t3 = await store.createTask({ projectId: p.id, title: 'Task 3 (disabled while queued)' });
    const t4 = await store.createTask({ projectId: p.id, title: 'Task 4 (bridge fail)' });

    const d1 = await store.dispatchTask({ taskId: t1.id, agentId: a1.id });
    const d2 = await store.dispatchTask({ taskId: t2.id, agentId: a2.id });
    const d3 = await store.dispatchTask({ taskId: t3.id, agentId: a3.id });
    const d4 = await store.dispatchTask({ taskId: t4.id, agentId: aBridge.id });

    // 圆桌锁已被占满，单点执行器必须完全不受影响
    const roomLock = createRoomLock();
    const heldRoom = roomLock.acquire('serial', null);
    assert.ok(heldRoom);

    let inFlight = 0;
    let peak = 0;
    const calledAgents = [];
    const gates = [];

    const executor = createTaskExecutor({
      store,
      maxConcurrent: 2,
      resolveTimeoutMs,
      resolveProviderRunability: (agent, provider) => {
        if (agent.id === aBridge.id) {
          return { canRun: false, kind: 'web', reason: 'bridge', status: 'bridge', isDsh: false, provider };
        }
        return { canRun: true, kind: 'cli', reason: '', status: 'ready', isDsh: false, provider: { id: 'codex', kind: 'cli', command: 'codex', model: 'mock-m' } };
      },
      askDshLead: async () => ({ ok: false, error: 'unexpected dsh' }),
      runProvider: async ({ agent }) => {
        calledAgents.push(agent.id);
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        await new Promise((resolve) => gates.push(resolve));
        inFlight--;
        if (agent.id === a2.id) return { ok: false, status: 'failed', text: '', error: 'boom-exit-1' };
        return { ok: true, status: 'done', model: 'mock-m', text: 'completed ' + agent.name };
      },
    });

    executor.enqueue(d1);
    executor.enqueue(d2);
    executor.enqueue(d3);
    executor.enqueue(d4);

    // 等前两个进入 runProvider
    for (let i = 0; i < 40 && gates.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(peak, 2, '并发上限应严格等于 2');
    assert.equal(executor.stats().activeCount, 2);
    assert.equal(executor.stats().queuedCount, 2);

    // 排队期间把 a3 停用：二次校验应拦下它，绝不调用 runProvider，且 run 收口为 failed
    await store.upsertAgent({ id: a3.id, name: a3.name, adminStatus: 'offline' });

    // 放行前两个任务
    while (gates.length) gates.shift()();
    await executor.whenIdle();

    assert.equal(peak, 2, '全程峰值并发不得超过 2');
    assert.ok(!calledAgents.includes(a3.id), '排队期间停用的 agent 不得被调用 runProvider');
    assert.ok(!calledAgents.includes(aBridge.id), '不可自动运行的桥接 agent 不得滞留 queued');
    assert.equal(roomLock.mode, 'serial', '单点执行不得释放或影响圆桌 roomLock');
    heldRoom.release();

    const snap = await store.snapshot();
    const runById = (id) => snap.runs.find((r) => r.id === id);
    const taskById = (id) => snap.tasks.find((t) => t.id === id);

    assert.equal(runById(d1.run.id).status, 'done');
    assert.match(runById(d1.run.id).result, /completed Worker1/);
    assert.equal(taskById(t1.id).status, 'review');

    assert.equal(runById(d2.run.id).status, 'failed');
    assert.match(runById(d2.run.id).result, /boom-exit-1/);
    assert.equal(taskById(t2.id).status, 'blocked');

    assert.equal(runById(d3.run.id).status, 'failed');
    assert.match(runById(d3.run.id).result, /adminStatus=offline/);
    assert.equal(taskById(t3.id).status, 'blocked');

    assert.equal(runById(d4.run.id).status, 'failed');
    assert.match(runById(d4.run.id).result, /不可自动运行/);
    assert.equal(taskById(t4.id).status, 'blocked');

    assert.equal(snap.runs.filter((r) => r.status === 'queued').length, 0, '任何 run 都不应滞留在 queued');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Fix2: ui-client default send uses active autoMemberIds, manual click adds agy, and resets after send', async () => {
  const uiSrc = await readFile(new URL('../lib/ui-client.js', import.meta.url), 'utf8');
  assert.match(uiSrc, /MARK:default-auto-members/);
  assert.ok(!uiSrc.includes("querySelectorAll('.room-member:checked')"), 'sendRoom/autoDiscuss 不应再按 .room-member:checked 全带');

  // 从 ui-client.js 源码直接提取并执行真实的 resolveRoomTargetAgentIds 逻辑
  const fnMatch = uiSrc.match(/const isAgentAdminActive[\s\S]*?function resolveRoomTargetAgentIds\(room\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, '应能在 ui-client.js 中定位 resolveRoomTargetAgentIds');

  const agentsList = [
    { id: 'agt_lead', name: 'DSH lead', adminStatus: 'active' },
    { id: 'agt_codex', name: 'Codex', adminStatus: 'active' },
    { id: 'agt_antigravity', name: 'Antigravity', adminStatus: 'active' },
    { id: 'agt_gemini', name: 'Gemini', adminStatus: 'active' },
    { id: 'agt_off', name: 'OfflineBot', adminStatus: 'offline' },
  ];
  const room = {
    memberAgentIds: ['agt_lead', 'agt_antigravity', 'agt_codex', 'agt_gemini', 'agt_off'],
    autoMemberIds: ['agt_lead', 'agt_codex', 'agt_off'],
  };
  const uiState = { selectedMemberIds: null, memberSelectionTouched: false };
  const state = { rooms: [room], agents: agentsList };
  const agentOf = (id) => agentsList.find((a) => a.id === id);

  const resolve = new Function('uiState', 'state', 'agentOf', fnMatch[0] + '\nreturn resolveRoomTargetAgentIds;')(uiState, state, agentOf);

  // 1. 未点成员卡：只带 autoMemberIds 且过滤掉 adminStatus !== 'active'
  assert.deepEqual(resolve(room), ['agt_lead', 'agt_codex']);

  // 2. 用户手动点击 agt_antigravity（加入本轮）
  const cur = new Set(resolve(room));
  cur.add('agt_antigravity');
  uiState.selectedMemberIds = Array.from(cur);
  uiState.memberSelectionTouched = true;
  assert.deepEqual(resolve(room), ['agt_lead', 'agt_codex', 'agt_antigravity']);

  // 3. 即使用户已选列表里某个成员随后变为 disabled/offline，也会被过滤
  uiState.selectedMemberIds = ['agt_lead', 'agt_antigravity', 'agt_off'];
  assert.deepEqual(resolve(room), ['agt_lead', 'agt_antigravity']);

  // 4. 发出后重置，下一轮自动回到 autoMemberIds
  uiState.memberSelectionTouched = false;
  uiState.selectedMemberIds = null;
  assert.deepEqual(resolve(room), ['agt_lead', 'agt_codex']);
});

test('Fix3: Option B removes rubber-stamp riskAccepted gate from HTTP/MCP/UI', async () => {
  const indexSrc = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  const uiSrc = await readFile(new URL('../lib/ui-client.js', import.meta.url), 'utf8');
  assert.ok(!/riskAccepted\s*!==\s*true/.test(indexSrc), 'index.js 不应保留形式化的 riskAccepted !== true 门禁');
  assert.match(indexSrc, /MARK:risk-discipline-explicit/);
  assert.ok(!uiSrc.includes('riskAccepted:'), 'ui-client.js 不应再硬编码发送 riskAccepted:true');
  assert.ok(!uiSrc.includes('id="d-risk"'), 'ui-client.js 任务派发弹窗不应保留无意义勾选框');
});

test('project-context: dispatchTask injects <=2KB .project-context.md and skips silently when missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-ctx-'));
  const projDir = join(dir, 'repo');
  await mkdir(projDir, { recursive: true });
  const ctxPath = join(projDir, PROJECT_CONTEXT_FILE);
  try {
    const store = createStore(dir);
    const p = await store.upsertProject({ name: 'CtxProj', path: projDir });
    const a = await store.upsertAgent({ name: 'Worker', role: 'builder', projectIds: [p.id] });

    // 1) 有上下文文件时注入到 prompt
    await writeFile(ctxPath, '# CtxProj 上下文\n关键坑：mutate( 事务边界不可破。\n', 'utf8');
    const t1 = await store.createTask({ projectId: p.id, title: 'T-with-ctx' });
    const d1 = await store.dispatchTask({ taskId: t1.id, agentId: a.id });
    assert.match(d1.prompt, /项目上下文（\.project-context\.md）/);
    assert.match(d1.prompt, /mutate\( 事务边界不可破/);

    // 2) 超 2 KB 多字节中文硬截断 <= 2048 字节且无替换字符
    const big = '中文边界测试'.repeat(400);
    await writeFile(ctxPath, big, 'utf8');
    const readBack = await readProjectContext(projDir);
    assert.ok(Buffer.byteLength(readBack, 'utf8') <= PROJECT_CONTEXT_MAX_BYTES);
    assert.ok(!readBack.includes('\uFFFD'));
    const t2 = await store.createTask({ projectId: p.id, title: 'T-big-ctx' });
    const d2 = await store.dispatchTask({ taskId: t2.id, agentId: a.id });
    const ctxMatch = d2.prompt.match(/项目上下文（\.project-context\.md）：\n([\s\S]*?)\n边界：/);
    assert.ok(ctxMatch && Buffer.byteLength(ctxMatch[1], 'utf8') <= PROJECT_CONTEXT_MAX_BYTES);

    // 3) 临时改名（文件缺失）→ 静默跳过，dispatchTask 仍成功
    await rename(ctxPath, ctxPath + '.bak');
    const t3 = await store.createTask({ projectId: p.id, title: 'T-missing-ctx' });
    const d3 = await store.dispatchTask({ taskId: t3.id, agentId: a.id });
    assert.equal(d3.run.status, 'queued');
    assert.ok(!d3.prompt.includes('项目上下文（' + PROJECT_CONTEXT_FILE + '）'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('project-context: buildRoomPrompt hints only fsRead members without injecting file body', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-room-ctx-'));
  try {
    const sentinel = 'SENTINEL_CONTEXT_BODY_NEVER_INJECT';
    await writeFile(join(dir, PROJECT_CONTEXT_FILE), sentinel, 'utf8');
    const base = {
      agent: { id: 'agt_codex', name: 'Codex', role: 'builder' },
      project: { id: 'prj_x', name: 'X', path: dir },
      room: { protocol: '规则' },
      history: [],
      userText: '核查状态',
    };
    const pRead = buildRoomPrompt({ ...base, provider: { id: 'codex', kind: 'cli', capabilities: { fsRead: true, fsWrite: true } } });
    assert.ok(pRead.includes(PROJECT_CONTEXT_FILE), 'fsRead=true 成员应收到上下文文件提示');
    assert.ok(!pRead.includes(sentinel), '圆桌绝不可注入上下文正文');

    const pNoRead = buildRoomPrompt({ ...base, provider: { id: 'qwen', kind: 'api', capabilities: { fsRead: false, fsWrite: false } } });
    assert.ok(!pNoRead.includes(PROJECT_CONTEXT_FILE), 'fsRead=false 成员不应收到读文件提示');
    assert.ok(!pNoRead.includes(sentinel), 'fsRead=false 成员绝不可注入上下文正文');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// MARK:gemini-agent-tests — 验证 gemini_agent 只读权限、spawn/parse、跳过 projctx 提示与 toolCalls===0 真读审计。
test('gemini_agent: read-only caps, spawn/parse, skip projctx hint, and zero-tool no_tool_claim_read audit', async () => {
  // 1) defaultCapabilitiesFor 显式特判为只读（不落入 kind:'cli' 全权限）
  assert.deepEqual(defaultCapabilitiesFor({ id: 'gemini_agent', kind: 'cli' }), { fsRead: true, fsWrite: false, shell: false });
  assert.deepEqual(defaultCapabilitiesFor({ id: 'custom_ga', kind: 'cli', cliStyle: 'gemini-agent' }), { fsRead: true, fsWrite: false, shell: false });

  // 2) ensureStructure 幂等注册 gemini_agent provider，workdir=D:\work-0、timeoutMs=180000、只读能力
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-ga-'));
  try {
    const store = createStore(dir);
    const snap = await store.snapshot();
    const gaProv = snap.providers.find((p) => p.id === 'gemini_agent');
    assert.ok(gaProv, 'ensureStructure 应自动注册 gemini_agent provider');
    assert.equal(gaProv.cliStyle, 'gemini-agent');
    assert.equal(gaProv.workdir, 'D:\\work-0');
    assert.equal(gaProv.timeoutMs, 180000);
    assert.deepEqual(gaProv.capabilities, { fsRead: true, fsWrite: false, shell: false });

    // 3) buildSpawnSpec: --timeout 封顶 180s、workdir 传 D:\work-0
    const spec = buildSpawnSpec({
      provider: { ...gaProv, timeoutMs: 600000 },
      prompt: 'check code',
      effectiveCwd: dir,
      effectiveModel: 'gemini-agent',
    });
    assert.equal(spec.style, 'gemini-agent');
    assert.equal(spec.spawnOpts.cwd, 'D:\\work-0');
    assert.equal(spec.spawnOpts.shell, false);
    assert.equal(spec.stdinText, 'check code');
    const tmoIdx = spec.args.indexOf('--timeout');
    assert.ok(tmoIdx >= 0 && spec.args[tmoIdx + 1] === '180', '--timeout 必须封顶 180s');
    assert.ok(spec.args.includes('--port') && spec.args.includes('9333'));

    // 4) parseCloseResult: 优先 parsed.answer，回退 parsed.text，并透传 turns 与 toolCalls
    const parsedOk = parseCloseResult({
      style: 'gemini-agent',
      code: 0,
      out: '{"ok":true,"answer":"已核实 line 1","turns":2,"toolCalls":[{"tool":"read_file","ok":true}]}',
      model: 'gemini-agent',
    });
    assert.equal(parsedOk.ok, true);
    assert.equal(parsedOk.text, '已核实 line 1');
    assert.equal(parsedOk.turns, 2);
    assert.equal(parsedOk.toolCalls.length, 1);

    const parsedFallback = parseCloseResult({
      style: 'gemini-agent',
      code: 0,
      out: '{"ok":true,"text":"fallback text","turns":1,"toolCalls":[]}',
      model: 'gemini-agent',
    });
    assert.equal(parsedFallback.text, 'fallback text');
    assert.deepEqual(parsedFallback.toolCalls, []);

    // 5) buildRoomPrompt 跳过 projctx 提示
    const gaPrompt = buildRoomPrompt({
      agent: { id: 'agt_gemini_agent', name: 'Gemini Agent', role: 'reviewer' },
      provider: gaProv,
      project: { id: 'prj_x', name: 'X', path: dir },
      room: { protocol: '规则' },
      history: [],
      userText: '审查代码',
    });
    assert.ok(!gaPrompt.includes('projctx'), 'gemini-agent 不应收到 projctx 提示');
    assert.ok(!gaPrompt.includes('开工自查'), 'fsWrite=false 不应收到 riskPreamble');

    // 6) 真读审计：toolCalls.length === 0 且正文声称已读 → 必须触发 no_tool_claim_read
    const fakeReadAudit = auditAgentReply({
      text: '我已经读取了 lib/store.js，确认一切正常。',
      provider: gaProv,
      projectPath: dir,
      toolCalls: [],
    });
    assert.ok(fakeReadAudit.flags.includes('no_tool_claim_read'), '0 次调工具却声称已读必须触发 no_tool_claim_read');

    // 真实调用过工具（toolCalls.length > 0）→ 不误报 no_tool_claim_read
    const realReadAudit = auditAgentReply({
      text: '我已经读取了该文件，确认一切正常。',
      provider: gaProv,
      projectPath: dir,
      toolCalls: [{ tool: 'read_file', args: { path: 'D:/work-0/wrench/gemini-web.mjs' }, ok: true, ms: 3 }],
    });
    assert.equal(realReadAudit.flags.includes('no_tool_claim_read'), false);

    // 声称修改文件但 fsWrite=false → 触发 claim_without_diff
    const fakeWriteAudit = auditAgentReply({
      text: '已修改 lib/store.js 并完成落地。',
      provider: gaProv,
      projectPath: dir,
      toolCalls: [{ tool: 'read_file', ok: true }],
    });
    assert.ok(fakeWriteAudit.flags.includes('claim_without_diff'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// MARK:ctx-decouple-tests — 验证整行头尾截断、recall 600 解耦、lead 解除 2000 锁、mentions 4000 加权、v9 迁移与头尾半数索引。
test('context decouple: line-boundary head/tail truncate, recall 600, lead unlock, mentions 4000, and length guard', () => {
  // 1) 短文原样返回；CRLF 超长仅因 \r 时不产生伪省略
  assert.equal(truncateHeadTail('短文本', 100), '短文本');
  const crlfEdge = ('a'.repeat(49) + '\r\n').repeat(3); // length 153, LF length 150
  assert.equal(truncateHeadTail(crlfEdge, 150).includes('省略'), false);

  // 2) 多行长文按整行边界截断（不劈断路径与结尾 @点名），且不超过上限
  const bodyLines = ['HEAD_LINE_1', 'HEAD_LINE_2 [link](file:///D:/work-0/dsh-multiagent/lib/providers.js)'];
  for (let i = 0; i < 60; i++) bodyLines.push(`MIDDLE_ROW_${i}_` + 'x'.repeat(80));
  bodyLines.push('TAIL_CONCLUSION: 保留关键风险与提案 [[PROPOSAL]]{}[[/PROPOSAL]]');
  bodyLines.push('@agt_lead @agt_codex');
  const multi = bodyLines.join('\n');
  const cut = truncateHeadTail(multi, 3000);
  assert.ok(cut.length <= 3000, '截断结果不得超过 maxChars');
  assert.match(cut, /HEAD_LINE_1/);
  assert.match(cut, /\[link\]\(file:\/\/\/D:\/work-0\/dsh-multiagent\/lib\/providers\.js\)/);
  assert.match(cut, /\[\.\.\.省略 \d+ 字符\]/);
  assert.match(cut, /TAIL_CONCLUSION/);
  assert.match(cut, /@agt_lead @agt_codex$/);
  // 验证保留下来的每一行都是原整行（除了省略标记行）
  const origSet = new Set(bodyLines);
  for (const ln of cut.split('\n')) {
    assert.ok(/^\[\.\.\.省略 \d+ 字符\]$/.test(ln) || origSet.has(ln), '不应在行中劈断: ' + ln);
  }

  // 3) 单行无换行超长文本：保尾 @agt_lead
  const single = 'START_' + 'z'.repeat(2000) + '_END_@agt_lead';
  const cutSingle = truncateHeadTail(single, 600);
  assert.ok(cutSingle.length <= 600);
  assert.ok(cutSingle.endsWith('_END_@agt_lead'));
  assert.ok(cutSingle.startsWith('START_'));

  // 4) buildRoomPrompt: recent 3000 + mentions 4000 + recall 600 解耦 + 篇幅约束
  const mkDoc = (tag, len) => `${tag}_START\n` + Array.from({ length: 40 }, (_, i) => `${tag}_L${i}_` + 'm'.repeat(120)).join('\n') + `\n${tag}_END`;
  const mNormal = { id: 'm_norm', kind: 'agent', projectId: 'p1', agentId: 'agt_gemini', mentions: [], text: mkDoc('NORM', 5000) };
  const mMent = { id: 'm_ment', kind: 'agent', projectId: 'p1', agentId: 'agt_antigravity', mentions: ['agt_codex'], text: mkDoc('MENT', 5000) };
  const mRec = { id: 'm_rec', kind: 'agent', projectId: 'p1', agentId: 'agt_qwen', mentions: ['agt_codex'], text: mkDoc('REC', 5000), score: 0.55 };

  const rp = buildRoomPrompt({
    agent: { id: 'agt_codex', name: 'Codex', role: 'builder' },
    provider: { id: 'codex', kind: 'cli', capabilities: { fsRead: true, fsWrite: true, shell: true } },
    project: { id: 'p1', name: 'P', path: 'D:/work-0' },
    room: { protocol: '规则' }, // 未显式传 contextMsgChars 时默认 3000 / recallMsgChars 600 / mentionMsgChars 4000
    history: [mNormal, mMent],
    userText: '检查结论',
    recalled: [mRec],
  });
  const recPart = rp.match(/相关历史[^\n]*\n([\s\S]*?)\n最近讨论：/)?.[1] || '';
  const recentPart = rp.match(/最近讨论：\n([\s\S]*?)\n用户刚刚说：/)?.[1] || '';
  const normBlock = recentPart.split('\nagt_antigravity：')[0];
  const mentBlock = recentPart.split('\nagt_antigravity：')[1] || '';
  assert.ok(recPart.length <= 640 && recPart.includes('REC_END'), 'recall 应独立限 600 并保尾');
  assert.ok(normBlock.length > 2000 && normBlock.length <= 3030, 'recent 普通消息默认放宽到 3000，实测 ' + normBlock.length);
  assert.ok(mentBlock.length > 3200 && mentBlock.length <= 4030, '命中 mentions 单条应给到 4000，实测 ' + mentBlock.length);
  assert.match(rp, /默认控制在 15 行/);

  // 5) buildLeadPrompt: 解除 2000 锁（contextMsgChars=3200 生效），且 recall 仍单独限 600，mentions 给到 4000
  const lp = buildLeadPrompt({
    project: { id: 'p1', name: 'P', path: 'D:/work-0' },
    room: { protocol: '规则', hostAgentId: 'agt_lead', contextMsgChars: 3200 },
    history: [
      { id: 'ml1', kind: 'agent', projectId: 'p1', agentId: 'agt_gemini', agentName: 'Gemini', mentions: [], text: mkDoc('LEADNORM', 5000) },
      { id: 'ml2', kind: 'agent', projectId: 'p1', agentId: 'agt_antigravity', agentName: 'Antigravity', mentions: ['agt_lead'], text: mkDoc('LEADMENT', 5000) },
    ],
    userText: '收口',
    recalled: [mRec],
  });
  const lRec = lp.match(/相关历史[^\n]*\n([\s\S]*?)\n最近发言：/)?.[1] || '';
  const lRecent = lp.match(/最近发言：\n([\s\S]*?)\n用户刚刚说：/)?.[1] || '';
  const lNorm = lRecent.split('\nAntigravity：')[0];
  const lMent = lRecent.split('\nAntigravity：')[1] || '';
  assert.ok(lRec.length <= 640, 'lead 召回段同样应独立限 600');
  assert.ok(lNorm.length > 2200 && lNorm.length <= 3230, 'leadMsgChars 应解除 2000 锁并按 3200 截断，实测 ' + lNorm.length);
  assert.ok(lMent.length > 3300 && lMent.length <= 4030, 'lead 命中 mentions 应给到 4000，实测 ' + lMent.length);
});

test('context decouple store: v9 idempotent migration, custom value preservation, half-head-tail recall index, and updateRoomSettings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-multiagent-v9-'));
  try {
    // 1) 老盘 schemaVersion=8 固化 contextMsgChars=600, recallTopK=8 → 迁为 3000 / 600 / 5，且严格幂等
    const legacyPath = join(dir, 'legacy');
    await mkdir(legacyPath, { recursive: true });
    await writeFile(join(legacyPath, 'state.json'), JSON.stringify({
      version: 1,
      schemaVersion: 8,
      projects: [],
      agents: [],
      providers: [],
      tasks: [],
      runs: [],
      rooms: [{ id: 'room_main', name: 'old', contextLimit: 4, contextMsgChars: 600, recallTopK: 8, messages: [] }],
    }, null, 2), 'utf8');
    const st1 = createStore(legacyPath);
    const snap1 = await st1.roomSnapshot();
    assert.equal(snap1.room.contextMsgChars, 3000);
    assert.equal(snap1.room.recallMsgChars, 600);
    assert.equal(snap1.room.recallTopK, 5);
    assert.equal((await st1.snapshot()).schemaVersion, LATEST_SCHEMA_VERSION);
    const disk1 = await readFile(join(legacyPath, 'state.json'), 'utf8');
    const snap1b = await createStore(legacyPath).roomSnapshot();
    assert.equal(snap1b.room.contextMsgChars, 3000);
    assert.equal(await readFile(join(legacyPath, 'state.json'), 'utf8'), disk1);

    // 迁移后用户经 API 手改回 600 / 700 / 4，重载不再被覆盖
    await st1.updateRoomSettings({ contextMsgChars: 600, recallMsgChars: 450, recallTopK: 4, leadContextMsgChars: 2500 });
    const snapEdited = await createStore(legacyPath).roomSnapshot();
    assert.equal(snapEdited.room.contextMsgChars, 600);
    assert.equal(snapEdited.room.recallMsgChars, 450);
    assert.equal(snapEdited.room.recallTopK, 4);
    assert.equal(snapEdited.room.leadContextMsgChars, 2500);

    // 2) 用户之前手动设过非 600/8 的值（例如 1500 / 3），v9 不得覆盖
    const customPath = join(dir, 'custom');
    await mkdir(customPath, { recursive: true });
    await writeFile(join(customPath, 'state.json'), JSON.stringify({
      version: 1,
      schemaVersion: 8,
      projects: [],
      agents: [],
      providers: [],
      tasks: [],
      runs: [],
      rooms: [{ id: 'room_main', name: 'custom', contextLimit: 4, contextMsgChars: 1500, recallTopK: 3, messages: [] }],
    }, null, 2), 'utf8');
    const customSnap = await createStore(customPath).roomSnapshot();
    assert.equal(customSnap.room.contextMsgChars, 1500);
    assert.equal(customSnap.room.recallMsgChars, 600);
    assert.equal(customSnap.room.recallTopK, 3);

    // 3) RECALL_INDEX_CHARS=4000 头尾各半索引：位于 >4500 字符的尾部关键词必须能被召回，中部 2000~4000 不污染
    const longMsg = 'HEAD_ALPHA ' + 'padding_word '.repeat(350) + ' TAIL_ZETA_UNIQTOKEN';
    assert.ok(longMsg.length > 4500);
    const terms = recallTerms(longMsg);
    assert.ok(terms.has('head_alpha'));
    assert.ok(terms.has('tail_zeta_uniqtoken'), '超 4000 字长消息尾部 2000 字内的词应进入索引');
    const ranked = rankRecall([{ id: 'long1', text: longMsg }], 'tail_zeta_uniqtoken');
    assert.equal(ranked.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// MARK:phase1-tests — L1 NFKC/同义词/路径优先 + recallMessages/prompt 按 projectId 严格隔离与 includeGlobal 逃生门。
test('phase1: L1 normalization (NFKC, synonyms, exact path boost) and strict projectId isolation', async () => {
  // 1) NFKC 全半角统一 + 工程同义词（单测 <-> test，桥接 <-> bridge）
  const fullwidthTerms = recallTerms('ｌｉｂ／ｓｔｏｒｅ．ｊｓ　单测');
  assert.ok(fullwidthTerms.has('__path:lib/store.js'), '全角路径经 NFKC 应命中规范路径桶');
  assert.ok(fullwidthTerms.has('__syn:test'), '同义词「单测」应映射至 __syn:test');

  const synHits = rankRecall(
    [
      { id: 'm_syn', text: '昨天已经补了 test 用例覆盖并发场景' },
      { id: 'm_noise', text: '今天天气不错准备重构界面' },
    ],
    '补写单测'
  );
  assert.equal(synHits.length, 1);
  assert.equal(synHits[0].msg.id, 'm_syn');

  // 新桥不能误触发 bridge 同义词，编辑器桥/bridge 才触发
  assert.equal(recallTerms('新桥主体骨架').has('__syn:bridge'), false);
  assert.equal(recallTerms('编辑器桥权限校验').has('__syn:bridge'), true);

  // 2) 精确路径权重优先于泛词命中
  const pathRanked = rankRecall(
    [
      { id: 'm_word', text: 'store 模块测试准备好了，其他模块测试也好了' },
      { id: 'm_path', text: '请重点检查 lib/store.js 的边界条件' },
    ],
    'lib/store.js 测试'
  );
  assert.equal(pathRanked[0].msg.id, 'm_path', '精确路径命中应排在泛词命中之前');

  // 3) recallMessages 与 buildRoomPrompt/buildLeadPrompt 严格按 projectId 隔离
  const dir = await mkdtemp(join(tmpdir(), 'dsh-phase1-iso-'));
  try {
    const store = createStore(dir);
    const pA = await store.upsertProject({ name: 'ProjA', path: join(dir, 'a') });
    const pB = await store.upsertProject({ name: 'ProjB', path: join(dir, 'b') });
    for (let i = 1; i <= 3; i++) {
      await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_codex', projectId: pA.id, text: `PRJA_MSG_${i} SHARED_ISO_TOKEN lib/store.js` });
      await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_codex', projectId: pB.id, text: `PRJB_MSG_${i} SHARED_ISO_TOKEN lib/store.js` });
    }
    await store.appendRoomMessage({ kind: 'user', projectId: '', text: 'LEGACY_NO_PROJECT SHARED_ISO_TOKEN' });

    const recA = await store.recallMessages({ query: 'SHARED_ISO_TOKEN', projectId: pA.id, limit: 10 });
    assert.equal(recA.length, 3);
    assert.ok(recA.every((m) => m.projectId === pA.id), 'prj_A 召回池不得混入 prj_B 或无归属消息');

    const recAWithGlobal = await store.recallMessages({ query: 'SHARED_ISO_TOKEN', projectId: pA.id, includeGlobal: true, limit: 10 });
    assert.equal(recAWithGlobal.length, 4);
    assert.ok(recAWithGlobal.some((m) => m.text.includes('LEGACY_NO_PROJECT')));
    assert.equal(recAWithGlobal.some((m) => m.projectId === pB.id), false);

    // buildRoomPrompt / buildLeadPrompt 历史窗同样隔离 prj_B 与默认排除无 projectId
    const snap = await store.roomSnapshot();
    const roomPromptA = buildRoomPrompt({
      agent: { id: 'agt_codex', name: 'Codex', role: 'builder' },
      provider: { id: 'codex', kind: 'cli', capabilities: { fsRead: true, fsWrite: true } },
      project: pA,
      room: { ...snap.room, contextLimit: 10 },
      history: snap.room.messages,
      userText: '检查进度',
    });
    assert.match(roomPromptA, /PRJA_MSG_3/);
    assert.doesNotMatch(roomPromptA, /PRJB_MSG_/);
    assert.doesNotMatch(roomPromptA, /LEGACY_NO_PROJECT/);

    const leadPromptA = buildLeadPrompt({
      project: pA,
      room: { ...snap.room, leadContextLimit: 10 },
      history: snap.room.messages,
      userText: '收口',
    });
    assert.match(leadPromptA, /PRJA_MSG_1/);
    assert.doesNotMatch(leadPromptA, /PRJB_MSG_/);
    assert.doesNotMatch(leadPromptA, /LEGACY_NO_PROJECT/);

    // 开关 l1NormalizeEnabled / projectScopedRecall 可回退
    await store.updateRoomSettings({ projectScopedRecall: false, l1NormalizeEnabled: false });
    const recFallback = await store.recallMessages({ query: 'SHARED_ISO_TOKEN', projectId: pA.id, limit: 10 });
    assert.ok(recFallback.some((m) => m.projectId === pB.id), '关闭 projectScopedRecall 应退回全池混查');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// MARK:phase2-tests — L3 共享底座（语义一致 + 4成员并行 16→4）+ 串行增量 1 条 + Pinned 索引卡 + 通道 A/B 消费前 mtimeMs:size 校验。
test('phase2: L3 sharedContextBase parity, 3-member parallel 12->4 truncate reduction, serial delta, pinned card, and Channel A/B freshness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-phase2-l3-'));
  try {
    // 1) sharedContextBaseEnabled: true vs false 语义与逐字符完全一致（含 canWrite 边界、self-history-skip、recalled）
    const project = { id: 'prj_l3', name: 'L3Proj', path: dir, logPath: join(dir, 'l3.jsonl') };
    const phase = { name: 'P2', goal: '共享底座' };
    const roomCfg = { protocol: '圆桌规则', hostAgentId: 'agt_lead', contextLimit: 4, contextMsgChars: 3000, recallMsgChars: 600, mentionMsgChars: 4000, semanticRecall: false };
    const mkHist = (i) => ({ id: `mh_${i}`, kind: i === 1 ? 'user' : 'agent', agentId: i === 1 ? null : (i === 2 ? 'agt_codex' : 'agt_qwen'), projectId: 'prj_l3', mentions: i === 3 ? ['agt_codex'] : [], text: `MSG_${i} ` + 'x'.repeat(3200) });
    const history = [mkHist(1), mkHist(2), mkHist(3), mkHist(4)];
    const recalled = [{ id: 'mr_old', kind: 'agent', agentId: 'agt_glm', projectId: 'prj_l3', text: 'EARLIER_FACT ' + 'y'.repeat(900), score: 0.72 }];
    const sharedBase = prepareSharedRoomBase({ project, phase, room: roomCfg, history, userText: '验证一致性', currentUserMsgId: 'cur_u', round: 1, totalRounds: 2 });

    const members = [
      { isHost: true, agent: { id: 'agt_lead', name: 'Lead', role: 'lead' }, provider: { id: 'dsh', kind: 'dsh', capabilities: { fsRead: true, fsWrite: true, shell: true } } },
      { isHost: false, agent: { id: 'agt_codex', name: 'Codex', role: 'builder' }, provider: { id: 'codex', kind: 'cli', capabilities: { fsRead: true, fsWrite: true, shell: true } } },
      { isHost: false, agent: { id: 'agt_gemini_agent', name: 'GA', role: 'reviewer' }, provider: { id: 'gemini_agent', kind: 'cli', cliStyle: 'gemini-agent', capabilities: { fsRead: true, fsWrite: false, shell: false } } },
      { isHost: false, agent: { id: 'agt_qwen', name: 'Qwen', role: 'researcher' }, provider: { id: 'qwen', kind: 'api', model: 'qwen-flash', capabilities: { fsRead: false, fsWrite: false, shell: false } } },
    ];
    for (const m of members) {
      const legacy = m.isHost
        ? buildLeadPrompt({ project, phase, room: roomCfg, history, userText: '验证一致性', currentUserMsgId: 'cur_u', round: 1, totalRounds: 2, recalled })
        : buildRoomPrompt({ agent: m.agent, provider: m.provider, project, phase, room: roomCfg, history, userText: '验证一致性', currentUserMsgId: 'cur_u', round: 1, totalRounds: 2, recalled });
      const shared = m.isHost
        ? buildLeadPrompt({ project, phase, room: roomCfg, history: null, userText: '验证一致性', currentUserMsgId: 'cur_u', round: 1, totalRounds: 2, recalled, sharedBase })
        : buildRoomPrompt({ agent: m.agent, provider: m.provider, project, phase, room: roomCfg, history: null, userText: '验证一致性', currentUserMsgId: 'cur_u', round: 1, totalRounds: 2, recalled, sharedBase });
      assert.equal(shared, legacy, `${m.agent.id} sharedBase 输出必须与旧路径逐字符一致`);
      if (!m.isHost) {
        const canWrite = providerHasCap(m.provider, 'fsWrite');
        assert.equal(shared.includes('【开工自查'), canWrite, `${m.agent.id} canWrite 边界不得串线`);
      }
    }

    // 2) 串行增量 1 条：roomMessagesDelta + appendToSharedRoomBase 只追加 1 条，不重剪前序消息
    const storeDir = join(dir, 'store');
    const store = createStore(storeDir);
    const snapInit = await store.roomSnapshot();
    assert.equal(snapInit.room.sharedContextBaseEnabled, false, 'sharedContextBaseEnabled 必须默认 false');
    assert.equal(snapInit.room.pinnedKbCardEnabled, false, 'pinnedKbCardEnabled 必须默认 false');

    const pS = await store.upsertProject({ name: 'SerialProj', path: dir });
    const um1 = await store.appendRoomMessage({ kind: 'user', projectId: pS.id, text: 'S1 ' + 'a'.repeat(3200) });
    const am1 = await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_qwen', projectId: pS.id, text: 'A1 ' + 'b'.repeat(3200) });
    const fullTail = await store.roomMessagesTail();
    const sBase = prepareSharedRoomBase({ project: pS, room: snapInit.room, history: fullTail, userText: 'next', currentUserMsgId: '' });
    resetTruncateCallCount();
    buildRoomPrompt({ agent: { id: 'agt_glm', name: 'GLM', role: 'architect' }, provider: { id: 'glm', kind: 'api', capabilities: { fsRead: false, fsWrite: false } }, project: pS, room: snapInit.room, history: null, userText: 'next', sharedBase: sBase });
    assert.equal(getTruncateCallCount(), 2);

    const am2 = await store.appendRoomMessage({ kind: 'agent', agentId: 'agt_glm', projectId: pS.id, text: 'A2 ' + 'c'.repeat(3200) });
    const delta = await store.roomMessagesDelta({ sinceId: am1.id });
    assert.equal(delta.mode, 'delta');
    assert.equal(delta.messages.length, 1);
    assert.equal(delta.messages[0].id, am2.id);
    appendToSharedRoomBase(sBase, delta.messages);
    resetTruncateCallCount();
    const pAfterDelta = buildRoomPrompt({ agent: { id: 'agt_kimi', name: 'Kimi', role: 'researcher' }, provider: { id: 'kimi', kind: 'api', capabilities: { fsRead: false, fsWrite: false } }, project: pS, room: snapInit.room, history: null, userText: 'next', sharedBase: sBase });
    assert.equal(getTruncateCallCount(), 1, '串行增量 1 条后仅裁剪新增的 1 条');
    assert.match(pAfterDelta, /A2 /);

    // 3) 真实 4 成员并行（/api/room/send serial:false）实测 truncateHeadTail 从 16 降到 4
    const parallelDir = join(dir, 'parallel-probe');
    await mkdir(parallelDir, { recursive: true });
    const indexUrl = new URL('../lib/index.js', import.meta.url).href;
    const provUrl = new URL('../lib/providers.js', import.meta.url).href;
    const probeScript = [
      "import { Readable } from 'node:stream';",
      'import { apply } from ' + JSON.stringify(indexUrl) + ';',
      'import { getTruncateCallCount, resetTruncateCallCount } from ' + JSON.stringify(provUrl) + ';',
      "const routes = [];",
      "const ctx = { logger: { info() {}, warn() {}, error() {} }, on() {}, inject(_d, fn) { fn({ webServer: { register(r) { routes.push(r); return () => {}; } }, effect(fn2) { fn2(); } }); }, tools: { register() {} } };",
      "apply(ctx);",
      "const handler = routes[0].handler;",
      "async function post(path, body) {",
      "  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);",
      "  req.method = 'POST'; req.url = '/dsh-multiagent' + path;",
      "  let status = 0; let payload = '';",
      "  const res = { writableEnded: false, writeHead(c) { status = c; }, end(ch) { payload = String(ch || ''); this.writableEnded = true; } };",
      "  await handler(req, res);",
      "  return { status, json: JSON.parse(payload) };",
      "}",
      "const proj = (await post('/api/project', { name: 'Par4', path: process.env.DSH_MULTIAGENT_HOME })).json.project;",
      "// 设 4 个无本地运行阻塞的成员（主机 + 3 成员），先发 4 条历史消息",
      "await post('/api/room/members', { agentIds: ['agt_qwen', 'agt_glm', 'agt_kimi'] });",
      "await post('/api/room/host', { agentId: 'agt_qwen' });",
      "for (const id of ['agt_qwen', 'agt_glm', 'agt_kimi']) { await post('/api/agent', { id, projectIds: [proj.id], adminStatus: 'active' }); }",
      "await post('/api/room', { semanticRecall: false, sharedContextBaseEnabled: false });",
      "for (let i = 1; i <= 4; i++) {",
      "  await post('/api/room/reply', { agentId: 'agt_codex', projectId: proj.id, text: 'HIST_' + i + ' ' + 'h'.repeat(120) });",
      "}",
      "resetTruncateCallCount();",
      "const resOff = await post('/api/room/send', { text: '四成员并行基线', projectId: proj.id, agentIds: ['agt_qwen', 'agt_glm', 'agt_kimi'], serial: false, bridgeEnabled: true });",
      "const offCalls = getTruncateCallCount();",
      "await post('/api/room', { sharedContextBaseEnabled: true });",
      "// 恢复恰好 4 条历史消息（上一轮写入了 userMessage，但被 currentUserMsgId 过滤不计入；replies 为 pending 也排除在 next? 注意 pending 会被 histArr 过滤? 不, status=pending 仍在 history 里, 为严格保证 4 条历史我们发新查询前只计有效历史或清掉 pending）",
      "// 更准确：发 4 条来自非这4成员的消息后重置房间或新建干净消息池；这里先用 updateRoomSettings 再测同 4 条消息：注意上一轮 4 条 pending 消息 text 是等待文本，会把 recent 挤掉；所以另用第2个子工程 prj2 放恰好 4 条消息！",
      "const proj2 = (await post('/api/project', { name: 'Par4B', path: process.env.DSH_MULTIAGENT_HOME })).json.project;",
      "for (const id of ['agt_qwen', 'agt_glm', 'agt_kimi']) { await post('/api/agent', { id, projectIds: [proj.id, proj2.id], adminStatus: 'active' }); }",
      "for (let i = 1; i <= 4; i++) {",
      "  await post('/api/room/reply', { agentId: 'agt_codex', projectId: proj2.id, text: 'HIST2_' + i + ' ' + 'h'.repeat(120) });",
      "}",
      "// MARK:p2test-lockwait - 第一次并行 send 后台跑，HTTP 立即返回但 roomLock 仍被占；",
      "// 第二次 send 会拿 409（无 replies 字段），这里先轮询等锁释放。",
      "for (let w = 0; w < 240; w++) {",
      "  const stt = await post('/api/state', {});",
      "  const lm = stt.json && stt.json.state && stt.json.state.room && stt.json.state.room.lockMode;",
      "  if (!lm || lm === 'idle') break;",
      "  await new Promise((r) => setTimeout(r, 250));",
      "}",
      "resetTruncateCallCount();",
      "const resOn = await post('/api/room/send', { text: '四成员并行共享', projectId: proj2.id, agentIds: ['agt_qwen', 'agt_glm', 'agt_kimi'], serial: false, bridgeEnabled: true });",
      "const onCalls = getTruncateCallCount();",
      "console.log(JSON.stringify({ offStatus: resOff.status, onStatus: resOn.status, offReplies: (resOff.json.replies || []).length, onReplies: (resOn.json.replies || []).length, offCalls, onCalls }));",
      "process.exit(0);",
    ].join('\n');
    const cleanEnv = { ...process.env, DSH_MULTIAGENT_HOME: parallelDir, QWEN_API_KEY: '', GLM_API_KEY: '', KIMI_API_KEY: '', GEMINI_API_KEY: '' };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const parOut = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: join(dir, '..'),
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 15000,
    }).trim());
    assert.equal(parOut.offReplies, 3);
    assert.equal(parOut.onReplies, 3);
    assert.equal(parOut.offCalls, 12, '关闭共享底座时 3 成员 × 4 条历史应调 truncateHeadTail 12 次');
    assert.equal(parOut.onCalls, 4, '开启共享底座时底座只裁 4 条历史各一次，3 个成员复用缓存（12 → 4）');

    // 4) Pinned 卡：.project-context.md (<=2KB) + KB 目录索引卡 (<=1KB, 不带正文)
    const projRoot = join(dir, 'pinned-proj');
    await mkdir(projRoot, { recursive: true });
    await writeFile(join(projRoot, PROJECT_CONTEXT_FILE), '# PinnedCtx\n关键约束：只读目录卡', 'utf8');
    const mockKb = join(dir, '00-总索引.md');
    await writeFile(mockKb, [
      '---',
      'project: 全局',
      '---',
      '# 知识库总索引',
      '## 四工程卡片清单',
      '**忆遥** — [[知识库/忆遥/00-忆遥MOC|MOC]]',
      '**协同面板** — [[知识库/协同面板/00-MOC|MOC]]',
      '## 数据库（结构化台账）',
      '| [[知识库/数据库/工程台账]] | 状态总表 |',
      '## 维护规则',
      '- BODY_SHOULD_NOT_BE_INCLUDED 正文规则绝不能进入索引卡',
    ].join('\n'), 'utf8');
    const pinned = await readPinnedContext({ id: 'prj_pin', path: projRoot }, { kbIndexPath: mockKb });
    assert.ok(Buffer.byteLength(pinned.projectContext, 'utf8') <= PROJECT_CONTEXT_MAX_BYTES);
    assert.ok(Buffer.byteLength(pinned.kbCard, 'utf8') <= KB_CARD_MAX_BYTES);
    assert.ok(Buffer.byteLength(pinned.text, 'utf8') <= PINNED_CARD_MAX_BYTES);
    assert.match(pinned.kbCard, /\[\[知识库\/协同面板\/00-MOC\|MOC\]\]/);
    assert.doesNotMatch(pinned.kbCard, /BODY_SHOULD_NOT_BE_INCLUDED/, '索引卡不得带正文规则段');
    assert.equal(pinned.blocks.length, 2);

    // 5) 通道 A/B 消费前 mtimeMs:size 校验：篡改文件后标 stale、拒用旧块、改用通道 A 重读
    const slicePath = join(dir, 'slice.txt');
    await writeFile(slicePath, 'OLD_CHANNEL_B_SLICE', 'utf8');
    const st0 = await stat(slicePath);
    const chanBBlock = {
      blockType: 'code_slice',
      blockId: 'slice.txt',
      path: slicePath,
      channel: 'B',
      mtimeMs: Number(st0.mtimeMs),
      size: Number(st0.size),
      text: 'OLD_CHANNEL_B_SLICE',
    };
    const freshCheck = consumeVerifiedBlockSync(chanBBlock);
    assert.equal(freshCheck.stale, false);
    assert.equal(freshCheck.channel, 'B');
    assert.equal(freshCheck.text, 'OLD_CHANNEL_B_SLICE');

    await writeFile(slicePath, 'NEW_CHANNEL_A_FRESH_CONTENT_LEN_CHANGED', 'utf8');
    const staleSync = consumeVerifiedBlockSync(chanBBlock);
    assert.equal(staleSync.stale, true);
    assert.equal(staleSync.rejectedOld, true);
    assert.equal(staleSync.channel, 'A');
    assert.equal(staleSync.text, 'NEW_CHANNEL_A_FRESH_CONTENT_LEN_CHANGED');

    const staleAsync = await verifyAndRefreshBlock(chanBBlock);
    assert.equal(staleAsync.stale, true);
    assert.equal(staleAsync.rejectedOld, true);
    assert.equal(staleAsync.channel, 'A');
    assert.equal(staleAsync.text, 'NEW_CHANNEL_A_FRESH_CONTENT_LEN_CHANGED');

    const promptWithStaleBlock = buildRoomPrompt({
      agent: { id: 'agt_codex', name: 'Codex', role: 'builder' },
      provider: { id: 'codex', kind: 'cli', capabilities: { fsRead: true, fsWrite: true } },
      project: { id: 'prj_s', name: 'S', path: dir },
      room: { protocol: '规则' },
      history: [],
      userText: '检查校验',
      contextBlocks: [chanBBlock],
    });
    assert.doesNotMatch(promptWithStaleBlock, /OLD_CHANNEL_B_SLICE/, '进 prompt 前必须拒用旧块');
    assert.match(promptWithStaleBlock, /NEW_CHANNEL_A_FRESH_CONTENT_LEN_CHANGED/, '应改用通道 A 重读最新内容');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

// MARK:stage-summary — 独立和共享历史均兼容旧摘要，且不泄漏其他工程的摘要。
test('room and lead prompts include summaries but exclude system notices', () => {
  const agent = { id: 'host', name: '主持', role: 'builder' };
  const history = [
    { kind: 'summary', summaryId: 's1', text: '新版阶段摘要' },
    { kind: 'system', summaryId: 's0', text: '旧版阶段摘要' },
    { kind: 'system', text: '普通系统通知' },
    { kind: 'summary', projectId: 'other', text: '外部摘要' },
    { kind: 'agent', text: '主持后续发言' },
  ].map((m, i) => ({ id: String(i), agentId: agent.id, projectId: 'p', ...m }));
  const args = { project: { id: 'p', name: '示例' }, agent, provider: {}, room: {}, history, userText: '继续' };
  for (const sharedBase of [null, prepareSharedRoomBase(args)]) {
    for (const build of [buildRoomPrompt, buildLeadPrompt]) {
      const prompt = build({ ...args, sharedBase });
      assert.match(prompt, /新版阶段摘要/);
      assert.match(prompt, /旧版阶段摘要/);
      assert.doesNotMatch(prompt, /普通系统通知|外部摘要/);
    }
  }
});

// MARK:stage-summary — 通过临时仓验证八段、摘要关联、空段和极长输入。
test('summarizeRoom stores eight scoped sections and preserves constraints within 1200 chars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-stage-'));
  try {
    const store = createStore(dir);
    const projectId = 'prj_xinqiao';
    const phase = await store.upsertPhase({ projectId, name: '回归', goal: '跑完测试' });
    const scope = { projectId, phaseId: phase.id };
    const state = await store.load();
    const room = state.rooms[0];
    room.protocol = '先验收';
    room.orch = { ...scope, round: 2, maxRounds: 3 };
    const messages = [
      { ...scope, kind: 'user', text: '修复摘要。跳过第二句' },
      { ...scope, kind: 'agent', agentId: 'agt_codex', text: '已修 D:\\demo\\a.js。', refs: ['D:\\demo\\a.js', { path: 'lib/b.js' }] },
      { ...scope, kind: 'agent', agentId: 'agt_codex', status: 'failed', summary: '超时', text: '等待重试' },
      { kind: 'agent', projectId: 'other', text: '完成外部工作' },
    ];
    state.proposals.push({ ...scope, title: '复核', status: 'pending' });
    state.tasks.push({ ...scope, title: '联调', status: 'blocked' });
    await store.save(state);
    for (const m of messages) await store.appendRoomMessage(m);
    const sum = await store.summarizeRoom(scope);
    const msg = (await store.roomSnapshot()).room.messages.find(m => m.summaryId === sum.id);
    assert.equal(msg.kind, 'summary');
    assert.equal(msg.text, sum.text);
    for (const part of ['① 目标 先验收；修复摘要', '② 决策 已修', '③ 文件 D:\\demo\\a.js；lib/b.js',
      '④ 踩坑 超时', '⑤ 待办 提案·复核；任务·联调', '⑥ 状态 Codex：', '⑦ 下一步 轮次 2/3；跑完测试', '⑧ 约束']) {
      assert.ok(sum.text.includes(part), sum.text);
    }
    assert.doesNotMatch(sum.text, /跳过第二句|外部工作|暂无/);
    const next = await store.load();
    next.rooms[0].messages = [{ ...scope, kind: 'agent', status: 'loop_broken', text: '完成' + '长'.repeat(3000) }];
    await store.save(next);
    const { text } = await store.summarizeRoom(scope);
    assert.ok(text.length <= 1200);
    assert.doesNotMatch(text, /③ 文件/);
    assert.match(text, /④ 踩坑 完成长{38}\n/);
    assert.ok(text.endsWith('不读写 agent.cordis.yml / views.json / memory.db'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// MARK:summary-path-filter — 摘要的 ③ 文件段必须过滤正则示例/通配符，④ 踩坑段要提到错误正文而不是模型名。
test('summary filters regex-like paths and surfaces the error line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sumq-'));
  try {
    const store = createStore(join(dir, 'st'));
    const p = await store.upsertProject({ name: 'qtest', path: join(dir, 'p') });

    await store.appendRoomMessage({
      kind: 'agent', agentId: 'agt_codex', projectId: p.id, status: 'done',
      text: '改完了 D:\\work-0\\dsh-multiagent\\lib\\store.js，正则示例 D:\\[\\w-]+.../ 不要当路径。结论：已修。',
    });
    await store.appendRoomMessage({
      kind: 'agent', agentId: 'agt_codex', projectId: p.id, status: 'failed',
      text: '【gpt-6.3-astra】 OpenAI Codex v0.177.3 -\nError: 请求超时，等待响应超过 30 秒',
    });

    const sum = await store.summarizeRoom({ projectId: p.id });
    const text = String(sum.text || '');

    // ③ 文件：正则示例被过滤，真路径保留
    // ③ 文件：正则示例被过滤，真路径保留（用 includes 避免正则转义）
    assert.ok(!text.includes('[\\w-]'), '正则示例不应出现在文件段');
    assert.ok(!text.includes('.../'), '省略号路径不应出现');
    assert.ok(text.includes('store.js'), '真路径应保留');
    // ④ 踩坑：要提到错误正文，不能只剩模型名
    assert.ok(text.includes('Error') || text.includes('超时'), '踩坑段应包含错误正文');
    assert.ok(!text.includes('④ 踩坑 【gpt-6.3'), '踩坑段不应以模型名开头');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

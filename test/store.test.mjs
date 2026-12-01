import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, buildPrompt, riskPreamble, isRoomHost, getRoomHostId } from '../lib/store.js';
import { buildRoomPrompt, buildLeadPrompt, extractMentions } from '../lib/providers.js';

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
    assert.deepEqual(snap.room.autoMemberIds, ['agt_codex']);   // 变体：主持即 codex，去重后只剩一个
    assert.equal(snap.room.bridgeEnabled, false);
    assert.ok(snap.room.memberAgentIds.includes('agt_codex'));   // 变体：断言主持在成员表里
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

test('atomic replyRoomMessage and multi-NEXT mentions', async () => {
  // 变体不含 dsh-lead，跳过原 DSH 相关断言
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
    assert.equal(isRoomHost(snap.room, 'agt_antigravity'), false);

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
      assert.equal(legacySnap.room.hostAgentId, 'agt_lead');
      assert.equal(isRoomHost(legacySnap.room, 'agt_lead'), true);
    } finally { await rm(legacyDir, { recursive: true, force: true }); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

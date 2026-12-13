import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { riskPreamble, defaultCapabilitiesFor, PROJECT_CONTEXT_FILE, getRoomHostId, consumeVerifiedBlockSync, extractKbDirectoryCard, KB_INDEX_CARD_ID, KB_CARD_MAX_BYTES, PINNED_CARD_MAX_BYTES, truncateUtf8Bytes } from './store.js';

const apiUsage = new Map();
let __truncateCallCount = 0;
export function getTruncateCallCount() { return __truncateCallCount; }
export function resetTruncateCallCount() { __truncateCallCount = 0; }

// MARK:head-tail-truncate — 按整行边界做头 60% / 尾 40% 截断（超长单行兜底时优先保尾部 @点名 与提案），
// 消除旧 .slice(0, N) 一刀切劈断路径、代码块与结尾 @agt_xxx 的问题。
export function truncateHeadTail(raw, maxChars) {
  __truncateCallCount++;
  const s = String(raw == null ? '' : raw);
  const limit = Math.max(1, Number(maxChars) || 0);
  if (!limit || s.length <= limit) return s;
  if (limit < 60) return s.slice(-limit);

  const norm = s.replace(/\r\n/g, '\n');
  if (norm.length <= limit) return norm;

  const lines = norm.split('\n');
  const markerReserve = 24;
  const budget = Math.max(24, limit - markerReserve);
  const tailBudget = Math.max(16, Math.floor(budget * 0.4));
  const headBudget = Math.max(16, budget - tailBudget);

  if (lines.length === 1) {
    const tailStr = norm.slice(-tailBudget);
    const maxHead = Math.max(0, limit - tailStr.length - markerReserve);
    const headStr = norm.slice(0, Math.min(headBudget, maxHead));
    const omitted = Math.max(1, norm.length - headStr.length - tailStr.length);
    const marker = '[...省略 ' + omitted + ' 字符]';
    const out = (headStr ? headStr + '\n' : '') + marker + '\n' + tailStr;
    return out.length <= limit ? out : out.slice(-limit);
  }

  // 1. 先从尾部按整行收集（优先保尾部的 @点名、遗留/风险、[[PROPOSAL]]）
  const tailLines = [];
  let tailLen = 0;
  let tailIdx = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const addLen = line.length + (tailLines.length ? 1 : 0);
    if (tailLen + addLen > tailBudget) break;
    tailLines.unshift(line);
    tailLen += addLen;
    tailIdx = i;
  }
  if (tailLines.length === 0) {
    tailIdx = lines.length - 1;
    const tailPart = lines[tailIdx].slice(-tailBudget);
    tailLines.push(tailPart);
    tailLen = tailPart.length;
  }

  // 2. 再从头部按整行收集（取 60% 与剩余预算的较小值，避免挤占尾部或重叠）
  const headLines = [];
  let headLen = 0;
  const effectiveHeadBudget = Math.min(headBudget, Math.max(0, budget - tailLen));
  for (let i = 0; i < tailIdx; i++) {
    const line = lines[i];
    const addLen = line.length + (headLines.length ? 1 : 0);
    if (headLen + addLen > effectiveHeadBudget) break;
    headLines.push(line);
    headLen += addLen;
  }
  if (headLines.length === 0 && tailIdx > 0 && effectiveHeadBudget > 20) {
    const headPart = lines[0].slice(0, effectiveHeadBudget);
    headLines.push(headPart);
    headLen = headPart.length;
  }

  let headStr = headLines.join('\n');
  const tailStr = tailLines.join('\n');
  let omitted = norm.length - (headStr.length + tailStr.length);
  if (omitted <= 0) return norm.slice(-limit);

  const buildOut = (h, t, om) => {
    const marker = '[...省略 ' + om + ' 字符]';
    return (h ? h + '\n' : '') + marker + (t ? '\n' + t : '');
  };

  let out = buildOut(headStr, tailStr, omitted);
  while (out.length > limit && headLines.length > 0) {
    headLines.pop();
    headStr = headLines.join('\n');
    omitted = Math.max(1, norm.length - headStr.length - tailStr.length);
    out = buildOut(headStr, tailStr, omitted);
  }
  if (out.length > limit && headStr.length > 0) {
    const marker = '[...省略 ' + omitted + ' 字符]';
    const allowHead = Math.max(0, limit - marker.length - tailStr.length - 2);
    headStr = allowHead > 0 ? headStr.slice(0, allowHead) : '';
    omitted = Math.max(1, norm.length - headStr.length - tailStr.length);
    out = buildOut(headStr, tailStr, omitted);
  }
  return out.length <= limit ? out : out.slice(-limit);
}

// MARK:provider-cap-single — 统一 provider 能力判定：优先显式 capabilities[key]，
// 缺失时统一委托 store.defaultCapabilitiesFor，取代原先三处重复推断。
export function providerHasCap(provider, key) {
  const cap = provider?.capabilities;
  if (cap && typeof cap[key] === 'boolean') return cap[key];
  return Boolean(defaultCapabilitiesFor(provider)[key]);
}

// MARK:project-scoped-recall — 统一消息项目归属判定：projectId 非空且未关闭隔离时，严格要求 m.projectId === projectId；
// 无 projectId 的早期消息仅在 includeGlobal=true 时作为逃生门放行。
function matchesProjectScope(m, projectId, { scoped = true, includeGlobal = false } = {}) {
  if (!scoped || !projectId) return true;
  const mp = String(m?.projectId || '').trim();
  return mp === projectId || (includeGlobal && !mp);
}

// MARK:recalled-format-dedup — buildRoomPrompt 与 buildLeadPrompt 共用的语义召回格式化。
function formatRecalledMessages(recalled, { recentIds, currentUserMsgId, maxChars, useAgentName = false, projectId = '', scoped = false, includeGlobal = false, clipFn = truncateHeadTail }) {
  return (Array.isArray(recalled) ? recalled : [])
    .filter((m) => m && m.text && !(m.id && recentIds.has(m.id)) && !(currentUserMsgId && m.id === currentUserMsgId) && matchesProjectScope(m, projectId, { scoped, includeGlobal }))
    .slice(0, 20)
    .map((m) => {
      const who = m.kind === 'user' ? '用户' : ((useAgentName && m.agentName) || m.agentId || 'agent');
      const sc = Number.isFinite(Number(m.score)) ? '［' + Number(m.score).toFixed(2) + '］' : '';
      return sc + who + '：' + clipFn(m, maxChars);
    }).join('\n');
}

export function providerStatus(provider) {
  if (!provider) return 'missing';
  if (provider.kind === 'cli') return provider.command && existsSync(provider.command) ? 'ready' : 'missing';
  if (provider.kind === 'app') return provider.appPath && existsSync(provider.appPath) ? 'bridge' : 'missing';
  if (provider.kind === 'web') return 'bridge';
  if (provider.kind === 'api') return provider.apiKeyEnv && process.env[provider.apiKeyEnv] ? 'ready' : 'unconfigured';
  return 'ready';
}

// MARK:provider-runability-single — 收敛三层重复的 provider 可用性/桥接判定（bridge filter / index canAuto / runProvider）。
// 判据与原先完全一致，返回 { canRun, kind, reason, status, isDsh, provider }。
export function resolveProviderRunability(agent, provider, providers) {
  const resolvedProvider = provider || (agent && Array.isArray(providers)
    ? providers.find((p) => p.id === agent.providerId || p.id === agent.id) || null
    : null);
  const isDsh = resolvedProvider?.kind === 'dsh' || agent?.providerId === 'dsh';
  const kind = resolvedProvider?.kind || (isDsh ? 'dsh' : '');
  const status = resolvedProvider ? providerStatus(resolvedProvider) : (isDsh ? 'dsh' : 'missing');
  if (isDsh) {
    return { canRun: true, kind: 'dsh', reason: '', status, isDsh: true, provider: resolvedProvider };
  }
  if (!resolvedProvider) {
    return { canRun: false, kind: '', reason: 'missing', status: 'missing', isDsh: false, provider: null };
  }
  if (status !== 'ready') {
    return { canRun: false, kind, reason: status, status, isDsh: false, provider: resolvedProvider };
  }
  if (kind !== 'cli' && kind !== 'api') {
    return { canRun: false, kind, reason: 'bridge', status, isDsh: false, provider: resolvedProvider };
  }
  return { canRun: true, kind, reason: '', status, isDsh: false, provider: resolvedProvider };
}

// MARK:timeout-resolve-single — 收敛四层重复的超时解析：显式 timeoutMs > provider.timeoutMs > 调用方指定的 fallback；
// 各层 fallback 不同（180000 / 120000 / 60000），必须作为参数传入，不统一默认值。
export function resolveTimeoutMs({ timeoutMs, provider, fallback }) {
  return Number(timeoutMs) || Number(provider?.timeoutMs) || Number(fallback);
}

// MARK:mentions — 从 agent 回复里提取"想听谁补充"。
// 支持两种写法：@agt_xxx 与 [NEXT:agt_a,agt_b]。只解析、不改正文，
// 避免污染历史；解析结果由 index.js 存到消息的 mentions 字段。
export function extractMentions(text) {
  const out = new Set();
  const s = String(text || '');
  for (const m of s.matchAll(/@(agt_[a-z0-9_]+)/gi)) out.add(m[1].toLowerCase());
  // MARK:mentions-multi-next — 用 matchAll 支持多个 [NEXT:...] 片段，原来 match 只取第一个。
  for (const next of s.matchAll(/\[NEXT:([^\]]+)\]/gi)) {
    for (const part of next[1].split(/[,\s]+/)) {
      const v = part.trim().toLowerCase();
      if (/^agt_/.test(v)) out.add(v);
    }
  }
  return Array.from(out);
}

// MARK:role-recall-query — 分工纪律要落到上下文上，不是只打印一行标签。
export const ROLE_RECALL_SUFFIX = {
  lead:       ' 结论 决策 收敛 待定项',
  architect:  ' 契约 边界 接口 跨工程影响 依赖',
  reviewer:   ' 缺陷 复现 反例 回归 风险 证据',
  builder:    ' 实现 任务 验收标准 diff 提交',
  researcher: ' 事实 资料 数据 出处 对比',
  ops:        ' 巡检 部署 回滚 环境 日志',
  external:   ' 外部视角 创意 类比',
};

export function buildRecallQuery(userText, role) {
  const suffix = ROLE_RECALL_SUFFIX[role || ''] || '';
  return String(userText || '') + suffix;
}

// MARK:role-duty — 把 role 从一行标签落成明确职责边界；未知 role 缺省不追加。
export const ROLE_DUTY = {
  lead:       '主持议程、收敛分歧、拍板下一步与待定项。不要亲自写业务实现；需要谁补证据就直接点名。',
  architect:  '定契约、拆边界、审查跨工程影响。不要替别人写实现；发现边界问题就写进「遗留/风险」。',
  reviewer:   '只读审查、找缺陷、给复现与反例、守住回归防线。不要直接改生产代码；每条质疑必须附证据。',
  builder:    '在既定边界内实现、跑测试、交付可验收 diff。不要擅自改契约或跨阶段揽活；卡住就明说阻塞点。',
  researcher: '查事实、整理资料、对比方案并标明出处。不要拍脑袋下结论；未核实的内容明确标注为推断。',
  ops:        '巡检环境、部署预检、验证回滚与日志健康。不要碰人格/记忆或业务契约；异常先保回滚路径。',
  external:   '提供外部视角、跨域类比与备选思路。不要抢主线裁决；把启发式建议与硬结论分开写。',
};

// MARK:channel-ab-freshness — 块进 prompt 前校验 mtimeMs:size；若文件变化标 stale 并拒用旧块、改用通道 A 重读。
function resolvePinnedBlockSync(pinnedCard) {
  if (!pinnedCard) return '';
  if (typeof pinnedCard === 'string') return truncateUtf8Bytes(pinnedCard, PINNED_CARD_MAX_BYTES);
  if (Array.isArray(pinnedCard.blocks) && pinnedCard.blocks.length > 0) {
    const parts = [];
    for (const blk of pinnedCard.blocks) {
      const res = consumeVerifiedBlockSync(blk, { maxBytes: blk.blockId === KB_INDEX_CARD_ID ? 8192 : (blk.maxBytes || 2048) });
      if (!res.ok || !res.text) continue;
      if (blk.blockId === KB_INDEX_CARD_ID) {
        const card = res.stale ? extractKbDirectoryCard(res.text, blk.maxBytes || KB_CARD_MAX_BYTES) : res.text;
        if (card) parts.push('【知识库目录索引卡】\n' + card);
      } else {
        parts.push('【' + (blk.blockId || PROJECT_CONTEXT_FILE) + '】\n' + res.text);
      }
    }
    return truncateUtf8Bytes(parts.join('\n\n'), PINNED_CARD_MAX_BYTES);
  }
  return truncateUtf8Bytes(String(pinnedCard.text || ''), PINNED_CARD_MAX_BYTES);
}

function resolveContextBlocksSync(contextBlocks) {
  if (!Array.isArray(contextBlocks) || contextBlocks.length === 0) return '';
  const parts = [];
  for (const blk of contextBlocks) {
    const res = consumeVerifiedBlockSync(blk, { maxBytes: blk?.maxBytes || 65536 });
    if (!res.ok || !res.text) continue;
    const tag = (blk.label || blk.blockId || blk.path || 'slice') + (res.stale ? ' [通道A重读]' : '');
    parts.push('【' + tag + '】\n' + res.text);
  }
  return parts.join('\n\n');
}

// MARK:l3-shared-base — Phase 2.1 共享上下文底座：并行 N 成员时历史过滤/裁剪/Pinned 卡仅执行一次，
// 底座只放不可变公共片段，严禁写入 canWrite / role / self-history-skip 等成员私有状态。
// MARK:stage-summary — 兼容旧版 system 摘要，普通系统通知仍不进入历史。
const isRoomSummary = m => m.kind === 'summary' || (m.kind === 'system' && !!m.summaryId);
const skipRoomNotice = m => !isRoomSummary(m) && (m.kind === 'system' || !!m.summaryId);

export function prepareSharedRoomBase({ project, phase, room, history, userText, currentUserMsgId, round, totalRounds, pinnedCard = null, contextBlocks = null } = {}) {
  const histLimit = Math.max(2, Math.min(20, Number(room?.contextLimit) || 4));
  const leadHistLimit = Math.max(2, Math.min(20, Number(room?.leadContextLimit) || 4));
  const msgChars = Math.max(200, Math.min(6000, Number(room?.contextMsgChars) || 3000));
  const leadMsgChars = Math.max(120, Math.min(6000, Number(room?.leadContextMsgChars || room?.contextMsgChars) || 3000));
  const recallMsgChars = Math.max(200, Math.min(2000, Number(room?.recallMsgChars) || 600));
  const mentionMsgChars = Math.max(msgChars, Math.min(6000, Number(room?.mentionMsgChars) || 4000));
  const leadMentionMsgChars = Math.max(leadMsgChars, Math.min(6000, Number(room?.mentionMsgChars) || 4000));
  const pid = String(project?.id || '').trim();
  const scoped = Boolean(pid) && room?.projectScopedRecall !== false;
  const allowGlobal = Boolean(room?.includeGlobalHistory === true);
  const histFilter = (m) => {
    if (!m) return false;
    if (currentUserMsgId && m.id === currentUserMsgId) return false;
    if (skipRoomNotice(m)) return false; // MARK:stage-summary
    if (!matchesProjectScope(m, pid, { scoped, includeGlobal: allowGlobal })) return false;
    return true;
  };
  const histArr = (Array.isArray(history) ? history : []).filter(histFilter);
  const clippedCache = new Map();
  const anonIds = new WeakMap();
  let anonSeq = 0;
  const clipMessage = (m, limit) => {
    let keyId = m?.id;
    if (!keyId && m && typeof m === 'object') {
      keyId = anonIds.get(m);
      if (!keyId) { keyId = '_anon_' + (++anonSeq); anonIds.set(m, keyId); }
    }
    const cacheKey = `${keyId || ''}:${limit}`;
    if (clippedCache.has(cacheKey)) return clippedCache.get(cacheKey);
    const val = truncateHeadTail(m?.text, limit);
    clippedCache.set(cacheKey, val);
    return val;
  };
  return {
    projectId: pid,
    scoped,
    allowGlobal,
    histLimit,
    leadHistLimit,
    msgChars,
    leadMsgChars,
    recallMsgChars,
    mentionMsgChars,
    leadMentionMsgChars,
    currentUserMsgId,
    round,
    totalRounds,
    userText,
    histArr,
    clippedCache,
    clipMessage,
    histFilter,
    riskHeader: riskPreamble(project),
    projectHeaderCore: project
      ? '当前项目：' + project.name + '（' + project.path + '）' + (project.description ? '\n项目定位（以此为准，不要按名字猜）：' + project.description : '')
      : '当前没有绑定项目',
    projectHeaderVerify: project
      ? '\n核实方式：不确定就先 list_dir / read_file 看项目根目录，README 与代码优先于名字和会议历史。'
      : '',
    phaseHeader: phase ? '当前阶段：' + phase.name + (phase.goal ? '\n阶段目标：' + phase.goal : '') : '当前阶段：未分阶段',
    roomProtocolHeader: room?.protocol ? '会议室规则：\n' + room.protocol : '',
    leadProtocolHeader: room?.protocol ? '会议室规则：' + room.protocol : '',
    pinnedCard,
    pinnedBlock: resolvePinnedBlockSync(pinnedCard),
    contextBlocksBlock: resolveContextBlocksSync(contextBlocks),
  };
}

// MARK:serial-delta — 串行链仅把新产生的 1 条（或少数几条）消息增量追加进共享底座，不重算前序历史。
export function appendToSharedRoomBase(base, newMessages = []) {
  if (!base || !Array.isArray(newMessages) || !newMessages.length) return base;
  const seen = new Set(base.histArr.map((m) => m?.id).filter(Boolean));
  for (const m of newMessages) {
    if (!base.histFilter(m)) continue;
    if (m.id && seen.has(m.id)) {
      const idx = base.histArr.findIndex((x) => x?.id === m.id);
      if (idx >= 0) {
        if (base.histArr[idx]?.text !== m.text) {
          for (const k of base.clippedCache.keys()) {
            if (k.startsWith(m.id + ':')) base.clippedCache.delete(k);
          }
        }
        base.histArr[idx] = m;
      }
      continue;
    }
    if (m.id) seen.add(m.id);
    base.histArr.push(m);
  }
  return base;
}

export function buildRoomPrompt({ agent, provider, project, phase, room, history, userText, currentUserMsgId, round, totalRounds, recalled, sharedBase = null, pinnedCard = null, contextBlocks = null }) {
  const base = sharedBase || null;
  // MARK:ctx-trim — 上下文剪枝：条数与单条长度都可配。默认收紧（6 条 / 600 字符），
  // 因为每轮每个 agent 都会重发一遍历史，条数×字数×agent 数就是重复成本。
  const histLimit = base ? base.histLimit : Math.max(2, Math.min(20, Number(room?.contextLimit) || 4));
  // MARK:recall-decouple / MARK:mentions-weight — recent 默认 3000，命中当前 agent.id 的 mentions 单条给 4000，召回条目独立限 600。
  const msgChars = base ? base.msgChars : Math.max(200, Math.min(6000, Number(room?.contextMsgChars) || 3000));
  const recallMsgChars = base ? base.recallMsgChars : Math.max(200, Math.min(2000, Number(room?.recallMsgChars) || 600));
  const mentionMsgChars = base ? base.mentionMsgChars : Math.max(msgChars, Math.min(6000, Number(room?.mentionMsgChars) || 4000));
  const targetAgentId = String(agent?.id || '').toLowerCase();
  const isMentionedToMe = (m) => Boolean(
    targetAgentId
    && Array.isArray(m?.mentions)
    && m.mentions.some((id) => String(id).toLowerCase() === targetAgentId)
  );
  // MARK:prompt-prune-p1 / MARK:project-scoped-recall — P1-1/P1-2 过滤 currentUserMsgId、普通系统通知，
  // 并在绑定单工程时严格按 m.projectId === project.id 隔离（消除 86.6% 跨工程历史混入）。
  const pid = base ? base.projectId : String(project?.id || '').trim();
  const scoped = base ? base.scoped : (Boolean(pid) && room?.projectScopedRecall !== false);
  const allowGlobal = base ? base.allowGlobal : Boolean(room?.includeGlobalHistory === true);
  const histArr = base
    ? base.histArr
    : (Array.isArray(history) ? history : []).filter((m) => {
        if (!m) return false;
        if (currentUserMsgId && m.id === currentUserMsgId) return false;
        if (skipRoomNotice(m)) return false; // MARK:stage-summary
        if (!matchesProjectScope(m, pid, { scoped, includeGlobal: allowGlobal })) return false;
        return true;
      });
  // MARK:self-history-skip — 不把"这个人自己上一条"重复喂回去：他记得自己说过什么，
  // 但把同一条再塞一遍只会占预算。保留最后一条以便衔接语气（预计算下标避免 O(n^2)）。
  let lastSameAgent = -1;
  if (agent?.id) {
    for (let i = histArr.length - 1; i >= 0; i--) {
      if (!isRoomSummary(histArr[i]) && histArr[i].agentId === agent.id) { lastSameAgent = i; break; }
    }
  }
  const clipFn = base ? base.clipMessage : ((m, lim) => truncateHeadTail(m?.text, lim));
  const recentArr = histArr
    // MARK:stage-summary — 摘要不参与主持人本人发言去重。
    .filter((m, idx) => isRoomSummary(m) || m.agentId !== agent?.id || idx === lastSameAgent)
    .slice(-histLimit);
  const recent = recentArr.map((m) => {
      const who = m.kind === 'user' ? '用户' : (m.agentId || 'agent');
      const limit = isMentionedToMe(m) ? mentionMsgChars : msgChars;
      return who + '：' + clipFn(m, limit);
    }).join('\n');
  // MARK:recalled-block — 语义召回段（store.recallMessages 的结果，已按相关度降序）。
  // 只有调用方显式传入非空 recalled 才出现；不传时整段为空串被 filter 掉，输出与改前逐字节一致。
  // 与「最近讨论」按 id 去重（已在最近 N 条里的不再重复喂），同时剔除本轮用户消息。
  // MARK:recall-decouple — 召回条目独立用 recallMsgChars（默认 600）截断，与 recent 的 3000 解耦。
  const recentIds = new Set(recentArr.map((m) => m.id).filter(Boolean));
  const recalledText = formatRecalledMessages(recalled, { recentIds, currentUserMsgId, maxChars: recallMsgChars, useAgentName: false, projectId: pid, scoped, includeGlobal: allowGlobal, clipFn });
  const pinnedBlock = base ? base.pinnedBlock : resolvePinnedBlockSync(pinnedCard);
  const ctxSliceBlock = base ? base.contextBlocksBlock : resolveContextBlocksSync(contextBlocks);
  // MARK:capability-header-prune — P1-3 按能力裁静态协议头：fsWrite=false 跳过 riskPreamble，
  // fsRead=false 同时跳过「自己去读项目文件」提示，消除矛盾指令并节省固定 token。
  const noTools = !providerHasCap(provider, 'fsRead');
  const canWrite = providerHasCap(provider, 'fsWrite');
  const roleName = agent.role || provider?.role || 'collaborator';
  const roleDuty = ROLE_DUTY[roleName] || '';
  const projectLine = base
    ? (project ? base.projectHeaderCore + (noTools ? '' : base.projectHeaderVerify) : base.projectHeaderCore)
    : (project ? '当前项目：' + project.name + '（' + project.path + '）' + (project.description ? '\n项目定位（以此为准，不要按名字猜）：' + project.description : '') + (noTools ? '' : '\n核实方式：不确定就先 list_dir / read_file 看项目根目录，README 与代码优先于名字和会议历史。') : '当前没有绑定项目');
  return [
    canWrite ? (base ? base.riskHeader : riskPreamble(project)) : '',
    '你是「' + agent.name + '」，在 DSH 多 Agent 作战会议室里参与讨论。',
    '角色：' + roleName,
    // MARK:role-duty — 有定义职责的 role 展开为段落约束；未知 role 缺省只打角色名。
    roleDuty ? '你的职责：' + roleDuty : '',
    agent.description ? '定位：' + agent.description : '',
    agent.instructions ? '你的长期角色指令：\n' + agent.instructions : '',
    projectLine,
    base ? base.phaseHeader : (phase ? '当前阶段：' + phase.name + (phase.goal ? '\n阶段目标：' + phase.goal : '') : '当前阶段：未分阶段'),
    base ? base.roomProtocolHeader : (room?.protocol ? '会议室规则：\n' + room.protocol : ''),
    round ? '这是第 ' + round + ' / ' + (totalRounds || round) + ' 轮协商。先回应其他人的具体观点，再给你的判断。' : '',
    '',
    // MARK:stage-contract — 对齐 Grok Bot（Chief of Staff + 专项分工、只在关键决策拉人）
    // 与 OpenManus（不做协商协议、规划器直接路由）：这里是"交货"不是"开会"。
    // MARK:prompt-prune — 原来这段 8 行 297 字符，压成 4 行，语义不丢。
    '【交货，不是开会】你是工序链上的一环，不是自由讨论的参与者。',
    '只做岗位内的事，不抢别人的活，不替 lead 裁决；不必等别人说完，也不必每条都向 lead 汇报，做完就交给下一手。',
    '交付物必须可验收：文件路径 / 命令输出 / 可点的页面；写“我做了”不算。卡住要说清卡在哪、需要谁给什么。',
    '不跨阶段揽活（不碰下一阶段的文件）；lead 只在阶段边界审查，所以什么算做完由你判断。',
    '',
    // MARK:role-duty-dedup — 已知 role 已在上方展开 ROLE_DUTY 明确职责，去掉下方通用「你的职责」避免每轮重复约 30 字；未知 role 保留通用句兜底。
    roleDuty ? '' : '你的职责：只从你的角色出发给出判断；可以反对其他 Agent，也可以反对 lead 给的拆法或前提；不要假装执行了没有执行的事。',
    // MARK:pruned-2026-12-13 — 模型升级请求指令，零引用已删
    // MARK:prompt-prune — 档位提示只对 api 类有用（cli 那边模型由 lead 传参决定，写这句是噪音）。
    provider?.kind === 'api' && provider?.model ? '当前档位：' + provider.model + '。' : '',
    // MARK:capabilities — 按「实际能力」而不是 kind 决定提示词。
    // 之前只按 kind 判断，导致 gemini_web（kind:'cli' 但实际是网页版、没有任何工具）
    // 被告知「你有 projctx，可以真的读工程」——它碰巧诚实回了「无法读取」，
    // 但换个模型就会编造。现在优先读 provider.capabilities，缺省时按 kind 推断。
    (() => {
      if (noTools) {
        return '你没有文件工具，看不到任何目录或文件：不要声称读过、列过或核实过某个路径。拿不准就标注为推断；确实需要看文件就说「无法读取」。';
      }
      // MARK:gemini-agent-skip-projctx — gemini-agent 仅认 read_file/list_dir/grep，跳过 projctx 工具清单防误调。
      if (provider?.cliStyle === 'gemini-agent' || provider?.id === 'gemini_agent') {
        return '';
      }
      if (providerHasCap(provider, 'fsRead')) {
        // MARK:project-context-inject — 圆桌不注入项目上下文正文（防错绑项目污染），仅提示有 fsRead 的成员按需先读。
        return '你有 projctx（project_map / list_dir / read_file / grep_project），可以真的读工程；先核实再判断，引用实际看到的内容。项目根有 ' + PROJECT_CONTEXT_FILE + ' 时先读它再动手。';
      }
      return '';
    })(),
    // MARK:pruned-2026-12-13 — 轻量任务分流指令，零引用已删
    '需要谁补充就在末尾写 @agt_xxx（可多个）。',
    // MARK:stage-contract — 交货格式：谁交了什么、验收怎么过、下一手要什么。
    '交货格式（按这个写，别的不必）：交付了什么 → 验收怎么过 → 下一手要知道什么 → 遗留/风险。',
    '有异议不要停下干活去吵：写进「遗留/风险」，同时按最合理的方式交付，lead 在阶段边界裁决。',
    '涉及改进或自我升级不要直接执行，末尾输出：',
    '[[PROPOSAL]]{"title":"","why":"","impact":"","rollback":"","kind":"change|self_upgrade|agent_upgrade|room_upgrade","targetType":"none|agent|room","targetAgentId":"agt_","instruction":""}[[/PROPOSAL]]',
    '提案会进入人工确认队列；用户批准前不生效。',
    '',
    pinnedBlock ? '项目索引卡（Pinned）：\n' + pinnedBlock : '',
    ctxSliceBlock ? '已校验上下文块：\n' + ctxSliceBlock : '',
    // MARK:recalled-block — 放在「最近讨论」之前：先给远处的相关结论，再接最近的对话脉络。
    recalledText ? '相关历史（按相关度，可能早于最近讨论）：\n' + recalledText : '',
    recent ? '最近讨论：\n' + recent : '',
    '用户刚刚说：\n' + userText,
    '（本轮以用户这句话的具体要求为准；上面的协议只在真要动手时才需要交代，不要拿它当开场白。）',
    '',
    (project?.path && !noTools) ? '需要核实代码事实就自己去读 ' + project.path + ' 下的文件；不要凭记忆编造文件内容，也不要把源码大段贴回回复。' : '',
    // MARK:member-length-guard — 上下文放宽到 3000 后给成员补默认篇幅约束，抑制模仿扩写；显式长报告要求时允许展开。
    '请直接回应，默认控制在 15 行（~1200 字）以内，结论先行、精简列点；仅用户明确要求清单或长报告时才展开；需要落地时给出下一步和验收。',
  ].filter(Boolean).join('\n');
}


export function buildLeadPrompt({ project, phase, room, history, userText, currentUserMsgId, round, totalRounds, recalled, sharedBase = null, agentNameMap = null, pinnedCard = null, contextBlocks = null }) {
  const base = sharedBase || null;
  // MARK:ctx-trim — lead 的历史同样可配，默认比普通 agent 更短（lead 只需要收口，不需要全文）
  const leadHistLimit = base ? base.leadHistLimit : Math.max(2, Math.min(20, Number(room?.leadContextLimit) || 4));
  // MARK:lead-chars-unlock — 解除原先 Math.min(2000, ...) 硬锁，优先用 room.leadContextMsgChars，否则与 room.contextMsgChars 同源（默认 3000）；
  // 召回段独立用 recallMsgChars（默认 600），点名主持的消息放宽到 mentionMsgChars（默认 4000）。
  const leadMsgChars = base ? base.leadMsgChars : Math.max(120, Math.min(6000, Number(room?.leadContextMsgChars || room?.contextMsgChars) || 3000));
  const recallMsgChars = base ? base.recallMsgChars : Math.max(200, Math.min(2000, Number(room?.recallMsgChars) || 600));
  const mentionMsgChars = base ? base.leadMentionMsgChars : Math.max(leadMsgChars, Math.min(6000, Number(room?.mentionMsgChars) || 4000));
  const hostId = String(getRoomHostId(room) || '').toLowerCase();
  const isMentionedToHost = (m) => Boolean(
    hostId
    && Array.isArray(m?.mentions)
    && m.mentions.some((id) => String(id).toLowerCase() === hostId)
  );
  // MARK:prompt-prune-p1 / MARK:project-scoped-recall — P1-1/P1-2 lead 同样过滤 currentUserMsgId、system/自动总结，并按 project.id 隔离历史窗。
  const pid = base ? base.projectId : String(project?.id || '').trim();
  const scoped = base ? base.scoped : (Boolean(pid) && room?.projectScopedRecall !== false);
  const allowGlobal = base ? base.allowGlobal : Boolean(room?.includeGlobalHistory === true);
  const sourceArr = base
    ? base.histArr
    : (history || []).filter((m) => m && !(currentUserMsgId && m.id === currentUserMsgId) && !skipRoomNotice(m) /* MARK:stage-summary */ && matchesProjectScope(m, pid, { scoped, includeGlobal: allowGlobal }));
  const recentArr = sourceArr.slice(-leadHistLimit);
  const clipFn = base ? base.clipMessage : ((m, lim) => truncateHeadTail(m?.text, lim));
  const recent = recentArr.map((m) => {
      const resolvedName = (agentNameMap instanceof Map ? agentNameMap.get(m.agentId) : null) || m.agentName;
      const who = m.kind === 'user' ? '用户' : (resolvedName || m.agentId || 'agent');
      const limit = isMentionedToHost(m) ? mentionMsgChars : leadMsgChars;
      return who + '：' + clipFn(m, limit);
    }).join('\n');
  // MARK:lead-recalled-block — 主持同样接收语义召回段，与「最近发言」按 id 去重并剔除 currentUserMsgId；
  // 未传或为空时整段为空串被 filter(Boolean) 滤掉，保证 semanticRecall 关闭时与改前逐字节一致。
  const recentIds = new Set(recentArr.map((m) => m.id).filter(Boolean));
  const recalledText = formatRecalledMessages(recalled, { recentIds, currentUserMsgId, maxChars: recallMsgChars, useAgentName: true, projectId: pid, scoped, includeGlobal: allowGlobal, clipFn });
  const pinnedBlock = base ? base.pinnedBlock : resolvePinnedBlockSync(pinnedCard);
  const ctxSliceBlock = base ? base.contextBlocksBlock : resolveContextBlocksSync(contextBlocks);
  return [
    base ? base.riskHeader : riskPreamble(project),
    '你是 DSH lead，本场会议的主持人与收口人；不是代码实现者。',
    base
      ? (project ? base.projectHeaderCore + base.projectHeaderVerify : base.projectHeaderCore)
      : (project ? '当前项目：' + project.name + '（' + project.path + '）' + (project.description ? '\n项目定位（以此为准，不要按名字猜）：' + project.description : '') + '\n核实方式：不确定就先 list_dir / read_file 看项目根目录，README 与代码优先于名字和会议历史。' : '当前没有绑定项目'),
    base ? base.phaseHeader : (phase ? '当前阶段：' + phase.name + (phase.goal ? '\n阶段目标：' + phase.goal : '') : '当前阶段：未分阶段'),
    base ? base.leadProtocolHeader : (room?.protocol ? '会议室规则：' + room.protocol : ''),
    round ? '这是第 ' + round + ' / ' + (totalRounds || round) + ' 轮协商。你要收口上一轮分歧，并给下一轮明确议题。' : '',
    pinnedBlock ? '项目索引卡（Pinned）：\n' + pinnedBlock : '',
    ctxSliceBlock ? '已校验上下文块：\n' + ctxSliceBlock : '',
    recalledText ? '相关历史（按相关度，可能早于最近讨论）：\n' + recalledText : '',
    recent ? '最近发言：\n' + recent : '',
    '用户刚刚说：\n' + userText,
    '（本轮以用户这句话的具体要求为准；上面的协议只在真要动手时才需要交代，不要拿它当开场白。）',
    '请用 4-8 行给出：结论、需要其他成员做什么、需要用户确认什么、下一步。不要写代码，不要假装执行。',
  ].filter(Boolean).join('\n');
}

export async function runApiProvider({ provider, prompt, timeoutMs, fetchImpl = globalThis.fetch, idleTimeoutMs, hardCapMs: hardCapMsOpt }) {
  const key = provider.apiKey || (provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : '');
  if (!key) return { ok: false, status: 'unconfigured', text: '', error: (provider.name || provider.id) + ' 缺少 ' + (provider.apiKeyEnv || 'API key') };
  const base = String(provider.baseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, status: 'failed', text: '', error: (provider.name || provider.id) + ' 缺少 baseUrl' };
  const endpoint = base + (provider.path || '/chat/completions');
  const day = new Date().toISOString().slice(0, 10);
  // MARK:api-usage-prune — 清理过期日期的计数，避免长跑进程 apiUsage 无限增长。
  const suffix = ':' + day;
  for (const k of apiUsage.keys()) {
    if (!k.endsWith(suffix)) apiUsage.delete(k);
  }
  const usageKey = (provider.id || provider.name || 'api') + suffix;
  const cap = Number(provider.dailyTokenLimit || 0);
  if (cap > 0 && (apiUsage.get(usageKey) || 0) >= cap) {
    return { ok: false, status: 'budget', text: '', error: (provider.name || provider.id) + ' 今日 token 预算已用完' };
  }
  // MARK:api-idle-timeout — API 通道改为 SSE 流式 + 空闲超时 + 硬上限：
  // 只要持续收到 chunk（含 reasoning_content / SSE 心跳）就重置空闲计时器；
  // 空闲阈值 90~180s（默认 120s），硬上限 30 分钟；非 text/event-stream 响应回退 res.text()。
  const resolvedTimeout = resolveTimeoutMs({ timeoutMs, provider, fallback: 120000 });
  const idleLimitMs = Number(idleTimeoutMs) > 0
    ? Number(idleTimeoutMs)
    : Math.max(90000, Math.min(180000, resolvedTimeout));
  const hardCapMs = Number(hardCapMsOpt) > 0 ? Number(hardCapMsOpt) : 1800000;
  const effectiveModel = (provider.modelEnv && process.env[provider.modelEnv]) || provider.model;
  const controller = new AbortController();
  const abortEntry = { controller, stopped: false };
  ACTIVE_ABORTS.add(abortEntry);
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let abortReason = '';
  let idleTimer = null;
  const resetIdle = () => {
    lastActivityAt = Date.now();
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!abortReason) abortReason = 'idle';
      controller.abort();
    }, idleLimitMs);
  };
  const hardTimer = setTimeout(() => {
    if (!abortReason) abortReason = 'hard';
    controller.abort();
  }, hardCapMs);
  const formatTimeoutError = () => {
    const nowMs = Date.now();
    if (abortReason === 'hard') {
      return '硬上限：总时长 ' + Math.round((nowMs - startedAt) / 1000) + 's 超过 ' + Math.round(hardCapMs / 1000) + 's';
    }
    if (abortReason === 'idle') {
      return '空闲超时：' + Math.round((nowMs - lastActivityAt) / 1000) + 's 无响应数据（总 ' + Math.round((nowMs - startedAt) / 1000) + 's）';
    }
    return 'timeout';
  };
  resetIdle();
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: effectiveModel,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: Number(provider.maxTokens) || 1200,
        temperature: provider.temperature == null ? 0.4 : Number(provider.temperature),
        ...(provider.reasoningEffort ? { reasoning_effort: provider.reasoningEffort } : {}),
        stream: true,
        ...(provider.streamOptions === false ? {} : { stream_options: { include_usage: true } }),
      }),
      signal: controller.signal,
    });
    resetIdle();
    if (!res.ok) {
      const raw = await res.text();
      return { ok: false, status: 'failed', text: '', error: (provider.name || provider.id) + ' HTTP ' + res.status + ': ' + raw.slice(0, 800) };
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    let content = '';
    let usage = null;
    if (contentType.includes('text/event-stream') && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let streamError = '';
      const onAbort = () => { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {} };
      controller.signal.addEventListener('abort', onAbort, { once: true });
      const handleLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let evt = null;
        try { evt = JSON.parse(payload); } catch { return; }
        if (evt?.error && !evt?.choices) {
          streamError = String(evt.error?.message || (typeof evt.error === 'string' ? evt.error : JSON.stringify(evt.error)));
          return;
        }
        const choice = evt?.choices?.[0];
        const piece = choice?.delta?.content;
        if (typeof piece === 'string' && piece.length > 0) {
          content += piece;
          if (content.length > 200000) content = content.slice(-200000);
        } else if (!content && typeof choice?.message?.content === 'string') {
          content = choice.message.content.slice(-200000);
        }
        const u = evt?.usage || choice?.usage;
        if (u && typeof u === 'object') usage = u;
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const hasData = typeof value === 'string' ? value.length > 0 : Boolean(value && value.byteLength > 0);
          if (hasData) {
            resetIdle();
            buf += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? '';
            for (const l of lines) handleLine(l);
          }
        }
        buf += decoder.decode();
        if (buf) handleLine(buf);
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        try { reader.releaseLock(); } catch {}
      }
      if (abortEntry.stopped) {
        return { ok: false, status: 'stopped', text: '', error: (provider.name || provider.id) + ' 已手动停止' };
      }
      if (controller.signal.aborted) {
        return { ok: false, status: 'timeout', text: '', error: (provider.name || provider.id) + ' ' + formatTimeoutError() };
      }
      if (!content.trim() && streamError) {
        return { ok: false, status: 'failed', text: '', error: (provider.name || provider.id) + ' ' + streamError.slice(0, 800) };
      }
    } else {
      // 兼容不支持流式的端点：非 text/event-stream 时回退 res.text() + JSON 解析
      const raw = await res.text();
      let json = null;
      try { json = JSON.parse(raw); } catch { return { ok: false, status: 'failed', text: '', error: (provider.name || provider.id) + ' 返回非 JSON' }; }
      content = json?.choices?.[0]?.message?.content;
      usage = json?.usage || null;
    }
    if (typeof content !== 'string' || !content.trim()) return { ok: false, status: 'failed', text: '', error: (provider.name || provider.id) + ' 返回空内容' };
    const used = Number(usage?.total_tokens || 0);
    if (used > 0) apiUsage.set(usageKey, (apiUsage.get(usageKey) || 0) + used);
    // MARK:api-model-tag — 补上 model，让会议室卡片也能显示 Qwen/GLM/Kimi 的实际档位
    return { ok: true, status: 'done', text: content.slice(-12000), usage: usage || null, model: effectiveModel || '' };
  } catch (error) {
    // MARK:api-error-status — 区分手动停止 / 超时 / 网络失败；原来把所有异常都标成 status:'timeout'。
    if (abortEntry.stopped) {
      return { ok: false, status: 'stopped', text: '', error: (provider.name || provider.id) + ' 已手动停止' };
    }
    const isTimeout = error?.name === 'AbortError' || controller.signal.aborted;
    const message = isTimeout ? formatTimeoutError() : String(error?.message || error);
    return { ok: false, status: isTimeout ? 'timeout' : 'failed', text: '', error: (provider.name || provider.id) + ' ' + message };
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(hardTimer);
    ACTIVE_ABORTS.delete(abortEntry);
  }
}

// MARK:timeout-no-default — 这里不能给 timeoutMs 默认值。原先写成 `timeoutMs = 180000`，
// 于是 effectiveTimeout 的 `Number(timeoutMs) || Number(provider.timeoutMs)` 里
// 第一项永远是 180000（truthy），provider 自带的 300000 从来没机会生效，
// agy 每次都在 180 秒被杀。
// MARK:kill-tree — Windows 下必须杀整棵进程树。
// 非 agy 的 codex 走 shell:true，实际链路是 cmd.exe → codex.cmd → node.exe。
// 超时时只 child.kill() 会砍掉最外层 cmd，底层 node 变成孤儿进程继续烧 token、
// 还占着 stdout 管道。这里用 taskkill /t /f 一次性把整棵树带走。
function killTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const k = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => { try { child.kill(); } catch {} });
      return;
    }
    child.kill('SIGKILL');
  } catch {
    try { child.kill(); } catch {}
  }
}

// MARK:hard-stop — 当前活跃的 CLI 子进程与 API AbortController。runProvider/runApiProvider
// 登记、结束时移除；/stop 时由 killAllActive() 一次性中止，不必等它们自己推理完（agy 一次可能几分钟）。
const ACTIVE_CHILDREN = new Set();
const ACTIVE_ABORTS = new Set();

/** 中止所有正在跑的 CLI 子进程与 API 请求；返回被中止的数量。 */
export function killAllActive() {
  let count = 0;
  for (const c of [...ACTIVE_CHILDREN]) {
    c.__killedByStop = true;
    killTree(c);
    count++;
  }
  ACTIVE_CHILDREN.clear();
  for (const entry of [...ACTIVE_ABORTS]) {
    entry.stopped = true;
    try { entry.controller.abort(); } catch {}
    count++;
  }
  ACTIVE_ABORTS.clear();
  return count;
}

// MARK:env-probe-cache — 进程级环境探测缓存（TTL 30s），可用 DSH_NO_ENV_CACHE=1 关闭；
// 首次调用必定真实执行；探测失败或未命中时不写负缓存，最坏仅多探测一次，绝不导致 API key 读不到。
const ENV_CACHE_TTL_MS = 30000;
let regCache = { at: 0, data: null };
let nodeDirCache = { at: 0, value: null };

function isEnvCacheDisabled(env = process.env) {
  const v = String(env?.DSH_NO_ENV_CACHE || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function clearEnvProbeCache() {
  regCache = { at: 0, data: null };
  nodeDirCache = { at: 0, value: null };
}

export function findNodeDir(opts = {}) {
  const env = opts.env || process.env;
  const noCache = isEnvCacheDisabled(env);
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : ENV_CACHE_TTL_MS;
  const checkExists = opts.existsSyncImpl || existsSync;
  if (!noCache && nodeDirCache.value !== null && (nowMs - nodeDirCache.at) < ttlMs) {
    return nodeDirCache.value;
  }
  const cands = [];
  try {
    const d = dirname(process.execPath);
    if (/node(\.exe)?$/i.test(process.execPath)) cands.push(d);
  } catch {}
  cands.push(join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin'));
  cands.push(join('D:', 'DSH', 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin'));
  cands.push(join(homedir(), 'AppData', 'Local', 'pnpm', 'bin'));
  const binName = (opts.platform || process.platform) === 'win32' ? 'node.exe' : 'node';
  for (const d of cands) {
    try {
      if (checkExists(join(d, binName))) {
        if (!noCache) nodeDirCache = { at: nowMs, value: d };
        return d;
      }
    } catch {}
  }
  return '';
}

function buildChildEnv(injectedKeys, nodeDir) {
  const env = { ...process.env, NO_COLOR: '1', ...injectedKeys };
  if (nodeDir) {
    // MARK:win-path-dedup — Windows 上 process.env 常以 `Path` 键存在，直接 `{ ...process.env, PATH: ... }`
    // 会同时存在 `Path` 和 `PATH`，导致 cmd.exe 拿到不含 nodeDir 的那一份。合并并去重所有大小写变体。
    let prevPath = '';
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'path') {
        if (!prevPath && env[k]) prevPath = String(env[k]);
        delete env[k];
      }
    }
    const sep = process.platform === 'win32' ? ';' : ':';
    env.PATH = prevPath ? (nodeDir + sep + prevPath) : nodeDir;
  }
  return env;
}

// MARK:child-env-keys / MARK:env-probe-cache — 从 Windows HKCU\Environment 批量读取用户级 API key，
// 进程内短缓存 30s（DSH_NO_ENV_CACHE=1 可关）。读失败时不写缓存，避免偶发失败锁死空缓存导致 API key 读不到。
export function readWindowsEnvKeys(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return {};
  const env = opts.env || process.env;
  const noCache = isEnvCacheDisabled(env);
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) ? opts.ttlMs : ENV_CACHE_TTL_MS;
  const runExec = opts.execFileSyncImpl || execFileSync;
  const wanted = ['DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'GLM_API_KEY', 'KIMI_API_KEY', 'DASHSCOPE_API_KEY', 'MOONSHOT_API_KEY', 'GEMINI_API_KEY'];
  const need = wanted.filter((k) => !env[k]);
  if (!need.length) return {};
  if (!noCache && regCache.data && (nowMs - regCache.at) < ttlMs) {
    const out = {};
    for (const k of need) {
      if (regCache.data[k]) out[k] = regCache.data[k];
    }
    return out;
  }
  const allFound = {};
  try {
    // MARK:reg-cache-safe — execFileSync 限 3 秒，且只有读成功才写缓存（存全部 wanted 键，按当前 env 过滤返回）。
    const raw = runExec('reg', ['query', 'HKCU\\Environment'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    for (const line of String(raw || '').split(/\r?\n/)) {
      const m = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+)$/);
      if (m && wanted.includes(m[1])) allFound[m[1]] = m[2].trim();
    }
    if (!noCache) regCache = { at: nowMs, data: allFound };
  } catch {
    return {};
  }
  const got = {};
  for (const k of need) {
    if (allFound[k]) got[k] = allFound[k];
  }
  return got;
}

// MARK:cli-spawn-spec — 按方言（gemini-web / gemini-agent / agy / codex）纯函数构造 spawn 命令、参数、选项与 stdin 内容。
export function buildSpawnSpec({ provider, prompt, cwd, effectiveCwd, effectiveModel }) {
  const isGeminiWeb = provider?.cliStyle === 'gemini-web';
  const isGeminiAgent = !isGeminiWeb && provider?.cliStyle === 'gemini-agent';
  const isAgy = !isGeminiWeb && !isGeminiAgent && (provider?.cliStyle === 'agy' || /agy(\.exe)?$/i.test(String(provider?.command || '')));
  if (isGeminiWeb) {
    // MARK:gemini-web-style — prompt 走 stdin，输出 --json
    const script = provider.scriptPath || 'D:/work-0/wrench/gemini-web.mjs';
    const args = [script, '--stdin', '--json'];
      const tmo = Math.max(60, Math.round((Number(provider.timeoutMs) || 300000) / 1000));
      // MARK:idle-timeout — 子脚本的 --timeout 语义已从「总时长」改成「空闲阈值」：
      // gemini-web.mjs 内部现在是「连续这么久没有新内容（且页面仍 busy）才判卡死」，
      // 另加 30 分钟硬上限。原来这里的 -10 是给外层死超时留的余量，两边都改成空闲判据后不再需要。
    args.push('--timeout', String(tmo));
    if (provider.port) args.push('--port', String(provider.port));
    return {
      style: 'gemini-web',
      command: provider.command || process.execPath,
      args,
      spawnOpts: { cwd: effectiveCwd, windowsHide: true, shell: false },
      stdinText: prompt,
    };
  }
  if (isGeminiAgent) {
    // MARK:gemini-agent-style — 只读审查代理：prompt 走 stdin、输出 --json、workdir 设 D:\work-0 防路径误报、--timeout 封顶 180s。
    const script = provider.scriptPath || 'D:/work-0/wrench/gemini-agent.mjs';
    const args = [script, '--stdin', '--json'];
    const tmo = Math.min(180, Math.max(30, Math.round((Number(provider.timeoutMs) || 180000) / 1000)));
    args.push('--timeout', String(tmo));
    if (provider.port) args.push('--port', String(provider.port));
    if (provider.maxTurns) args.push('--max-turns', String(provider.maxTurns));
    return {
      style: 'gemini-agent',
      command: provider.command || process.execPath,
      args,
      spawnOpts: { cwd: provider.workdir || effectiveCwd || 'D:\\work-0', windowsHide: true, shell: false },
      stdinText: prompt,
    };
  }
  if (isAgy) {
    // agy 方言：--print 放最后，不走 stdin，shell:false 避免括号/引号被 shell 解释
    const args = ['--model', effectiveModel, '--dangerously-skip-permissions'];
    if (cwd) args.push('--add-dir', cwd);
    args.push('--print', prompt);
    return {
      style: 'agy',
      command: provider.command,
      args,
      // MARK:agy-cwd-fallback — antigravity.workdir 收窄后，无项目视图（没有 project.path）时会落回
    // process.cwd()，那是 DSH 进程自己的工作目录，不受控。显式兜到 D:\work-0。
    spawnOpts: { cwd: effectiveCwd || 'D:\\work-0', windowsHide: true, shell: false },
      stdinText: null,
    };
  }
  const cmd = /\s/.test(provider.command) && !/^".*"$/.test(provider.command)
    ? '"' + provider.command + '"'
    : provider.command;
  return {
    style: 'codex',
    command: cmd,
    // MARK:codex-bypass — codex exec 启动时 approval=never + sandbox=read-only，
    // 导致 projctx/read_file 报「MCP tool call requires approval, but approval policy is never」，
    // exec 报 orchestrator_helper_exit_nonzero（elevated 沙箱要求 setup helper 刷新端口）。
    // agy 早就在 L716 传了 --dangerously-skip-permissions，codex 这边一直没有对称的处理。
    // 2026-12-13 改：不再用 --dangerously-bypass-approvals-and-sandbox（那会把 sandbox 也关掉，
// 等于给 CLI 直改磁盘任意路径的能力 —— 这正是红线被穿的技术根因）。
// 改用 --approve-for-me：实测 sandbox = workspace-write [workdir, /tmp, $TMPDIR]，
// 能写工作区、审批自动通过不卡住，但写不到工作区外（红线在 qq-bridge，天然够不着）。
// 需要 CLI >= 0.177.x（旧版 0.162 没这个参数）。
    args: ['exec', '--skip-git-repo-check', '--color', 'never', '--approve-for-me', '--model', effectiveModel, '-'],
    spawnOpts: { cwd: effectiveCwd, windowsHide: true, shell: true },
    stdinText: prompt + '\n',
  };
}

// MARK:cli-parse-close — 按方言与中止标记纯函数解析子进程退出结果。
export function parseCloseResult({ style, code, signal, out = '', err = '', model = '', killedByStop = false, killedByLoop = false }) {
  if (killedByStop) {
    return { ok: false, status: 'stopped', text: out.trim().slice(-12000), model, error: '已手动停止' };
  }
  if (killedByLoop) {
    return { ok: false, status: 'loop_broken', text: out.trim().slice(-12000), model, error: 'stdout 死循环熔断' };
  }
  if (style === 'gemini-web' || style === 'gemini-agent') {
    // MARK:gemini-web-json — gemini-web 用 --json 输出 {"ok":true,"model":"gemini-web","text":"..."}，
    // gemini-agent 输出 {"ok":true,"answer":"...","turns":N,"toolCalls":[...]}；
    // 退出码按脚本约定映射成会议室能理解的状态。
    let parsed = null;
    try {
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
      parsed = JSON.parse(line);
    } catch {}
    const statusMap = { 0: 'done', 2: 'unconfigured', 3: 'timeout', 4: 'failed', 5: 'failed', 6: 'failed' };
    const st = statusMap[code] ?? 'failed';
    // MARK:answer-empty-guard — `??` 只在 null/undefined 时回落，answer 为空串时不会落到 text，
    // 而下面 L648 的 `!== ''` 判断为 false 会回落到原始 stdout（整段 JSON）。显式把空串也当成缺失。
    const _ans = parsed?.answer;
    const rawBody = (_ans != null && String(_ans) !== '') ? _ans : parsed?.text;
    const bodyText = rawBody != null && String(rawBody) !== ''
      ? String(rawBody).slice(-12000)
      : out.trim().slice(-12000);
    const res = {
      ok: code === 0,
      status: st,
      text: bodyText,
      model,
      error: code === 0 ? '' : (parsed?.error ? String(parsed.error).slice(-2000) : (err.trim().slice(-2000) || (style + ' exit ' + code))),
    };
    if (style === 'gemini-agent') {
      res.turns = Number.isFinite(Number(parsed?.turns)) ? Number(parsed.turns) : 0;
      res.toolCalls = Array.isArray(parsed?.toolCalls) ? parsed.toolCalls : [];
    }
    return res;
  }
  const body = out.trim() || err.trim();
  const exitDesc = code === null ? ('signal ' + (signal || 'unknown')) : ('exit ' + code);
  return {
    ok: code === 0,
    status: code === 0 ? 'done' : 'failed',
    text: body.slice(-12000),
    model,
    error: code === 0 ? '' : (exitDesc + (err ? ': ' + err.slice(-2000) : '')),
  };
}

export async function runProvider({ provider, agent, prompt, cwd, timeoutMs }) {
  const runability = resolveProviderRunability(null, provider);
  if (!runability.canRun) {
    const err = runability.status !== 'ready'
      ? (provider?.name || provider?.id || 'provider') + ' 当前是 ' + runability.status + '，走人工/应用桥接'
      : (provider?.name || provider?.id || 'provider') + ' 当前走应用/网页桥接';
    return { ok: false, status: 'bridge', text: '', error: err };
  }
  if (runability.kind === 'api') return await runApiProvider({ provider, prompt, timeoutMs });
  if (runability.kind !== 'cli') {
    return { ok: false, status: 'bridge', text: '', error: (provider.name || provider.id) + ' 当前走应用/网页桥接' };
  }
  const isAgy = provider.cliStyle === 'agy' || /agy(\.exe)?$/i.test(String(provider.command || ''));
  // agy 的写入位置由进程 cwd 决定，--add-dir 只负责授权；默认给固定工作区。
  const effectiveCwd = cwd || provider.workdir || process.cwd();
  const effectiveTimeout = resolveTimeoutMs({ timeoutMs, provider, fallback: 180000 });
  // MARK:model-inherit-guard — agent.model === 'inherit' 不是合法的模型 id，不能原样传给 --model。
  const agentModel = (agent?.model && agent.model !== 'inherit') ? agent.model : '';
  const effectiveModel = provider.model || agentModel || (isAgy ? 'gemini-4-neon-high' : (process.env.DSH_CODEX_MODEL || 'deepseek-v4-pro'));
  const spec = buildSpawnSpec({ provider, prompt, cwd, effectiveCwd, effectiveModel });
  return await new Promise((resolve) => {
    let child;
    // MARK:cli-node-path — 探测真实 node.exe 目录并合并到子进程 PATH，叠加 HKCU\Environment 的 API key。
    const childEnv = buildChildEnv(readWindowsEnvKeys(), findNodeDir());
    try {
      child = spawn(spec.command, spec.args, { ...spec.spawnOpts, env: childEnv });
    } catch (e) {
      resolve({ ok: false, status: 'failed', text: '', error: String(e?.message || e) });
      return;
    }
    // MARK:hard-stop — 登记活跃子进程，/stop 时直接中止。
    if (child && child.pid) ACTIVE_CHILDREN.add(child);
    let out = '', err = '', settled = false;
    // MARK:stdout-loop-detect — P0-2 provider 层 stdout 死循环检测。
    const loopMonitor = createStdoutLoopMonitor();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) ACTIVE_CHILDREN.delete(child);
      resolve(result);
    };
    // MARK:idle-timeout — 从「总时长超时」改成「空闲超时」。
    // 原来是从启动算起 effectiveTimeout 毫秒到点就杀，哪怕子进程一直在正常输出——
    // agy 改 772 行代码跑了 15 分钟，活全干完了，被杀在最后一刻，返回一句 "timeout"。
    // 现在只有「连续 IDLE_LIMIT 毫秒没有任何输出（stdout/stderr 都算）」才判僵死；
    // 另留 HARD_CAP 兜底防无限跑，但那个值远大于任何正常任务。
    const IDLE_LIMIT_MS = Math.max(120000, Math.min(600000, Number(effectiveTimeout) || 180000));
    const HARD_CAP_MS = Math.max(3600000, IDLE_LIMIT_MS * 6);
    // MARK:idle-timeout — gemini-web 是「静默等待」型：--json 模式下子脚本在整个生成期间
    // 不往 stdout/stderr 写任何东西，只在最后一次性吐出 JSON。拿它跟 agy/codex 一样按静默时长判，
    // 会在 IDLE_LIMIT（默认 300s）把还在正常等待的子进程杀掉，而它内部那套
    // 「DOM 文本有没有增长 + 30 分钟 hardCap」的判断根本轮不到执行。
    // 所以对这类子进程：外层只留硬上限，空闲判据完全交给脚本自己。
    const silentByDesign = spec.style === 'gemini-web' || spec.style === 'gemini-agent';
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    const timer = setInterval(() => {
      const nowMs = Date.now();
      const idle = nowMs - lastOutputAt;
      const total = nowMs - startedAt;
      if (!silentByDesign && idle > IDLE_LIMIT_MS) {
        // MARK:kill-tree — 杀整棵进程树。
        killTree(child);
        finish({
          ok: false, status: 'timeout', text: out.slice(-20000),
          error: '空闲超时：' + Math.round(idle / 1000) + 's 没有任何输出（总 ' + Math.round(total / 1000) + 's）',
        });
        return;
      }
      if (total > HARD_CAP_MS) {
        killTree(child);
        finish({
          ok: false, status: 'timeout', text: out.slice(-20000),
          error: '硬上限：总时长 ' + Math.round(total / 1000) + 's 超过 ' + Math.round(HARD_CAP_MS / 1000) + 's',
        });
      }
    }, 5000);
    child.stdout?.on('data', (b) => {
      lastOutputAt = Date.now();
      const chunk = b.toString();
      out += chunk;
      if (out.length > 200000) out = out.slice(-200000);
      if (!settled) {
        const hit = loopMonitor.feed(chunk);
        if (hit.loopDetected) {
          child.__killedByLoop = true;
          killTree(child);
          finish({
            ok: false,
            status: 'loop_broken',
            text: out.trim().slice(-12000),
            model: effectiveModel,
            error: 'stdout 死循环熔断：30 秒内重复行 ' + hit.count + ' 次且净增 ' + hit.netGrowth + ' 字符（< 100）',
          });
        }
      }
    });
    child.stderr?.on('data', (b) => { lastOutputAt = Date.now(); err += b.toString(); if (err.length > 50000) err = err.slice(-50000); });
    child.on('error', (e) => finish({ ok: false, status: 'failed', text: out, error: String(e?.message || e) }));
    child.on('close', (code, signal) => {
      finish(parseCloseResult({
        style: spec.style, code, signal, out, err, model: effectiveModel,
        killedByStop: Boolean(child.__killedByStop),
        killedByLoop: Boolean(child.__killedByLoop),
      }));
    });
    // MARK:stdin-epipe-guard — 子进程秒退时向 stdin 写会异步触发 EPIPE error 事件，先挂空 listener。
    child.stdin?.on('error', () => {});
    if (spec.stdinText !== null) {
      try { child.stdin?.write(spec.stdinText); child.stdin?.end(); } catch {}
    }
  });
}

// MARK:workspace-fingerprint — P0-1 & P0-2 共用轻量工作区指纹（异步浅遍历，不依赖 git）：
// 用于判定本轮执行前后工作区是否真实发生文件变动（假跑审计 claim_without_diff + 死循环熔断）。
const FP_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', '.cache', '__pycache__']);
// MARK:audit-multi-base / MARK:serial-fingerprint-reuse — 多目录指纹：agent 可能同时在 project.path 之外的目录干活
// （agy 写 provider.workdir、--add-dir 授权的目录）。只扫 project.path 会漏掉这些改动，
// 导致 claim_without_diff 误报。这里把多个目录的指纹拼起来再哈希。
// Detailed 版本同时返回按目录缓存的 byDir Map，并支持 opts.reuseByDir 供串行链在相邻成员间复用未变目录指纹。
export async function workspaceFingerprintMultiDetailed(dirs, opts = {}) {
  const list = [...new Set((Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean))];
  const byDir = new Map();
  if (list.length === 0) return { fingerprint: '', byDir, reusedDirs: 0, scannedDirs: 0 };
  const reuse = opts.reuseByDir instanceof Map ? opts.reuseByDir : null;
  let reusedDirs = 0;
  let scannedDirs = 0;
  const parts = [];
  for (const d of list) {
    let one;
    if (reuse && reuse.has(d)) {
      one = reuse.get(d);
      reusedDirs++;
    } else {
      one = await workspaceFingerprint(d, opts).catch(() => '');
      scannedDirs++;
    }
    byDir.set(d, one);
    parts.push(d + '=' + one);
  }
  const fingerprint = list.length === 1
    ? byDir.get(list[0])
    : createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
  return { fingerprint, byDir, reusedDirs, scannedDirs };
}

export async function workspaceFingerprintMulti(dirs, opts = {}) {
  const { fingerprint } = await workspaceFingerprintMultiDetailed(dirs, opts);
  return fingerprint;
}

export async function workspaceFingerprint(projectPath, { maxDepth = 3, maxEntries = 500 } = {}) {
  if (!projectPath || !existsSync(projectPath)) return '';
  const root = resolve(String(projectPath));
  const items = [];
  async function walk(dir, rel, depth) {
    if (items.length >= maxEntries || depth > maxDepth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (items.length >= maxEntries) break;
      if (ent.name.startsWith('.bak-')) continue;
      const full = join(dir, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) {
        if (FP_IGNORE_DIRS.has(ent.name)) continue;
        await walk(full, r, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = await stat(full);
          items.push(r + ':' + st.size + ':' + Math.trunc(st.mtimeMs));
        } catch {}
      }
    }
  }
  await walk(root, '', 0);
  return createHash('sha256').update(items.join('\n')).digest('hex').slice(0, 24);
}

// MARK:host-audit — P0-1 宿主侧确定性假跑审计（零额外 token）：
// 检查三类违约：claim_without_diff / no_tool_claim_read / missing_cited_path。
// （providerHasCap 已收敛至文件顶部，统一复用 store.defaultCapabilitiesFor）

const REDLINE_FILES = new Set(['agent.cordis.yml', 'views.json', 'memory.db']);
const PLACEHOLDER_PATH_RE = /(?:^|[/\\])(?:path[/\\]to|example|foo|bar|xxx|your[_-]?file)\b|[<>]/i;

function extractCitedPaths(replyText) {
  const s = String(replyText || '');
  const found = new Set();
  const add = (raw) => {
    let p = String(raw || '').trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
    p = p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
    if (!p || p.length > 260) return;
    if (/^https?:\/\//i.test(p)) return;
    if (PLACEHOLDER_PATH_RE.test(p)) return;
    const base = p.split(/[/\\]/).pop()?.toLowerCase() || '';
    if (REDLINE_FILES.has(base)) return;
    found.add(p);
  };
  for (const m of s.matchAll(/file:\/\/\/([A-Za-z]:\/[^)#\s"'`]+)/g)) add(m[1]);
  for (const m of s.matchAll(/`((?:[A-Za-z]:[/\\])?(?:[\w.\-\u4e00-\u9fa5]+[/\\])+[\w.\-\u4e00-\u9fa5]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|yml|yaml|sh|ps1|css|html|txt))`/g)) add(m[1]);
  for (const m of s.matchAll(/(?<![A-Za-z0-9_/:])([A-Za-z]:[/\\](?:[\w.\-\u4e00-\u9fa5]+[/\\])+[\w.\-\u4e00-\u9fa5]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|py|yml|yaml|sh|ps1|css|html|txt))/g)) add(m[1]);
  return Array.from(found).slice(0, 20);
}

// MARK:audit-multi-base — 引用的相对路径要按多个基准解析，不能只按 project.path。
// 原来的 bug：agent 在 D:\work-0\dsh-multiagent-4n 干活、引用 `lib/store.js`，
// 而 project.path 是 D:\work-0\final0017 → resolve 出来必然不存在 → 100% 误报。
// 现在按 [project.path, ...extraBases] 依次尝试，任一存在即算有效。
export function auditAgentReply({ text: replyText, provider, projectPath, projectPaths = [], beforeFingerprint = '', afterFingerprint = '', toolCalls } = {}) {
  // 合并所有解析基准（去重、去空、只留存在的目录）
  const bases = [...new Set([projectPath, ...(Array.isArray(projectPaths) ? projectPaths : [])].filter(Boolean))];
  const raw = String(replyText || '');
  const flags = [];
  const details = [];

  // 1) claim_without_diff: 声称改动/写入了文件，但无写权限或工作区指纹未变
  const strippedWrite = raw
    .replace(/(?:未|没有|并未|尚未|不(?:会|要|能|打算)?)(?:改动|修改|写入|更新|新建|创建|删除|修复|动过?)[^，。；\n]*/g, '')
    .replace(/\b(?:did not|didn't|have not|haven't|will not|won't|not)\s+(?:modify|edit|write|change|update|create|delete|patch)\b[^.,;\n]*/gi, '');
  const claimsWrite = /(?:已(?:经)?(?:修改|改动|更新|写入|新建|创建|删除|修复|替换|落地|重构|补全|补齐|加上|删掉|实现并写入)|(?:modified|updated|wrote|created|deleted|edited|patched|fixed)\s+(?:file|the\s+file|[\w./-]+\.(?:js|mjs|cjs|ts|json|md|py|css|html)))/i.test(strippedWrite);
  if (claimsWrite) {
    if (!providerHasCap(provider, 'fsWrite')) {
      flags.push('claim_without_diff');
      details.push('无写入能力（fsWrite=false）却声称已修改文件');
    // MARK:audit-empty-project — 原来这里多写了 `projectPath &&`：「全部项目」视图（projectPath===''）下
    // 调带 provider.workdir 的 agent（如 agy），index 已对 workdir/addDirs 算好前后指纹，却被直接跳过。
    // 只要两份指纹都非空就比对；指纹为空（没有任何可扫目录）时仍不判。
    } else if (beforeFingerprint && afterFingerprint && beforeFingerprint === afterFingerprint) {
      flags.push('claim_without_diff');
      details.push('声称已修改文件，但工作区指纹前后未变化');
    }
  }

  // 2) no_tool_claim_read: 无文件读取能力（fsRead=false）却声称已读取/核实文件，
  //    或支持工具调用回传（如 gemini-agent）且 toolCalls.length === 0 却声称已读取/核实文件。
  const hasZeroReportedTools = Array.isArray(toolCalls) && toolCalls.length === 0;
  if (!providerHasCap(provider, 'fsRead') || hasZeroReportedTools) {
    // MARK:negation-sentence-skip — 原来的做法是先把「无法读取」这类否定片段删掉再看有没有「已核实」，
    // 于是「已核实无法读取该文件」被削成「已核实」→ 误报。改成先按句切分，含否定词的整句直接排除。
    const NEG_RE = /(?:无法|不能|没法|没有工具|无文件工具|看不到|未(?:能)?)(?:读取|查看|访问|核实|检查|读到|列出)|(?:cannot|can't|unable to|did not|didn't)\s+(?:read|check|inspect|verify|list|access)/i;
    const strippedRead = raw
      .split(/[，。；，。；\n]/)
      .filter((seg) => !NEG_RE.test(seg))
      .join('');
    const claimsRead = /(?:已(?:经)?(?:读取|查看|核实|检查|读过|看过|列出|打开|检索)|(?:经|通过)\s*(?:read_file|list_dir|grep_project|grep|核实|查看)|我(?:读了|看了|查看了|检查了|核实了)|(?:I\s+(?:read|checked|inspected|verified|listed)\s+(?:the\s+)?(?:file|dir|code|source)))/i.test(strippedRead);
    if (claimsRead) {
      flags.push('no_tool_claim_read');
      details.push(
        !providerHasCap(provider, 'fsRead')
          ? '无文件读取能力（fsRead=false）却声称已读取/核实文件'
          : '工具调用次数为 0（toolCalls.length===0）却声称已读取/核实文件'
      );
    }
  }

  // 3) missing_cited_path: 引用的文件路径在磁盘上不存在
  const validBases = bases.filter((b) => existsSync(b));
  if (validBases.length > 0) {
    const cited = extractCitedPaths(raw);
    const missing = [];
    for (const cp of cited) {
      if (isAbsolute(cp)) {
        if (!existsSync(cp)) missing.push(cp);
      } else {
        // 多基准：任一目录下存在即算有效；全都找不到才报
        const found = validBases.some((b) => existsSync(resolve(b, cp)));
        if (!found) missing.push(cp);
      }
    }
    if (missing.length > 0) {
      flags.push('missing_cited_path');
      details.push('引用路径不存在: ' + missing.slice(0, 5).join(', '));
    }
  }

  return { flags, details, checkedAt: new Date().toISOString() };
}

export function formatAuditWarning(audit) {
  if (!audit || !Array.isArray(audit.flags) || audit.flags.length === 0) return '';
  const tail = Array.isArray(audit.details) && audit.details.length ? ' — ' + audit.details.join('；') : '';
  return '\n\n[宿主审计警告] ' + audit.flags.join(', ') + tail;
}

// MARK:turn-loop-detector — P0-2 编排层死循环检测：
// recentTurns 环形缓冲 + key = sha256(agentId|projectId|phaseId|normalize(userText))，
// 120 秒内 3 次且工作区指纹未变即熔断（status: 'loop_broken'）。
export function normalizeTurnText(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function turnLoopKey({ agentId = '', projectId = '', phaseId = '', userText = '' } = {}) {
  const payload = [agentId, projectId, phaseId, normalizeTurnText(userText)].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

export function createTurnLoopDetector({ maxEntries = 64, windowMs = 120000, threshold = 3 } = {}) {
  const recentTurns = [];
  return {
    checkAndRecord({ agentId = '', projectId = '', phaseId = '', userText = '', fingerprint = '', nowMs = Date.now() } = {}) {
      const key = turnLoopKey({ agentId, projectId, phaseId, userText });
      const fp = String(fingerprint || '');
      let priorMatches = 0;
      for (const entry of recentTurns) {
        if (entry.key === key && (nowMs - entry.ts) <= windowMs && entry.fingerprint === fp) {
          priorMatches++;
        }
      }
      recentTurns.push({ key, ts: nowMs, fingerprint: fp });
      if (recentTurns.length > maxEntries) recentTurns.shift();
      const count = priorMatches + 1;
      return { broken: count >= threshold, count, key };
    },
    size() { return recentTurns.length; },
    clear() { recentTurns.length = 0; },
  };
}

// MARK:stdout-loop-monitor — P0-2 provider 层 stdout 死循环检测：
// 同规范化行在 30 秒内出现 15 次且期间唯一行净增 < 100 字符即判定卡死。
export function createStdoutLoopMonitor({ windowMs = 30000, repeatLimit = 15, minNetGrowth = 100 } = {}) {
  let lineBuf = '';
  const seenLines = new Set();
  let uniqueLen = 0;
  const lineEvents = new Map();

  function processLine(rawLine, nowMs) {
    const norm = String(rawLine || '').trim().replace(/\d+/g, '#').replace(/\s+/g, ' ').slice(0, 200);
    if (norm.length < 3) return null;
    if (!seenLines.has(norm)) {
      seenLines.add(norm);
      uniqueLen += norm.length;
    }
    let arr = lineEvents.get(norm);
    if (!arr) { arr = []; lineEvents.set(norm, arr); }
    arr.push({ ts: nowMs, uniqueLen });
    const cutoff = nowMs - windowMs;
    while (arr.length && arr[0].ts < cutoff) arr.shift();
    if (arr.length >= repeatLimit) {
      const netGrowth = uniqueLen - arr[0].uniqueLen;
      if (netGrowth < minNetGrowth) {
        return { loopDetected: true, line: norm, count: arr.length, netGrowth };
      }
    }
    return null;
  }

  return {
    feed(chunk, nowMs = Date.now()) {
      lineBuf += String(chunk || '');
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';
      for (const line of lines) {
        const hit = processLine(line, nowMs);
        if (hit) return hit;
      }
      return { loopDetected: false };
    },
  };
}

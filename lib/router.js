// MARK:task-router — 按客观可判定维度（io_mode / scope / artifact / redline）的纯函数任务路由器。
// 零 LLM、零文件/网络 I/O、零 store 依赖；相同 (text, ctx) 必产出相同结果（可离线重放）。
// 规则优先级：信号冲突降级 → R1(probe) → R2(redline) → R3(none+copy) → R4(none) → R5(ops)
//           → R6(read+review) → R7(read) → R8(write+multi/cross_repo) → R9(write+single) → R0(fallback)。

export const DEFAULT_FALLBACK_AGENTS = ['agt_lead'];

/**
 * 显式关键词与模式清单（便于审计、单测与调优）。
 * 原则：仅依据首行标题 + 显式约束 + 路径/红线信号做确定性字符串判定。
 */
export const ROUTER_KEYWORDS = Object.freeze({
  // 1) 探针 / 连通性测试（无文件读取需求时归 artifact='probe', io_mode='none'）
  probe: [
    '探针测试',
    '额度探针',
    '探针',
    'PONG',
    '确认链路通',
    '并发试探',
    '锁还在吗',
    '只在回答里原样输出这一句',
  ],
  probePatterns: [
    /只回[一两二三四五六七八九十\d]+[个]?(?:字|句|字母|大写字母)/,
    /^第二轮[：:]\s*(?:收到|在的)/,
  ],

  // 2) 纯文本 / 禁工具约束（显式声明不要读写文件或工具）
  noFs: [
    '只要文本',
    '不要写文件',
    '不写文件',
    '不要调用任何工具',
    '纯讨论',
    '只做讨论',
    '概念讨论',
  ],

  // 3) 禁写 / 只读约束（命中后禁止落入 write；若同时出现正向写意图则判为信号冲突并降级为 read）
  forbidWrite: [
    '只读',
    '不要改任何文件',
    '不改任何文件',
    '不要改文件',
    '不改文件',
    '不要修改任何文件',
    '不要真的修改任何文件',
    '不修改任何文件',
    '先别改代码',
    '先别改',
    '别改代码',
    '不改任何代码',
    '不改代码',
    '禁写',
    '禁止写',
    '禁止改写',
    '只给方案',
    '只出方案',
  ],

  // 4) 明确需要本地 fsRead 的读/核查信号（红线：命中后绝不落入无工具 API）
  readSignals: [
    '请你去读',
    '去读',
    '读一下',
    '第一行是什么',
    '第一行原样',
    '核实代码',
    '看代码',
    '读代码',
    '具体文件',
    '复审',
    '审查',
    'Review',
    '评估',
    '分析',
    '回顾',
    '检验',
    '检查',
    '能力矩阵',
    '可用性矩阵',
    '作战基线',
    '目前进度',
    '项目进度',
    '设计任务',
    '判断',
    '工作对象',
    '审查对象',
  ],

  // 5) 正向写/改代码或文档意图（在剥离否定短语与“已完成”过去时后再匹配）
  writeSignals: [
    '只改',
    '修改',
    '改写',
    '改成',
    '修 bug',
    '修bug',
    '修三个',
    '修复',
    '全盘修复',
    '重写',
    '写到',
    '只写文件',
    '落地',
    '实现',
    '重构',
    '结构性改造',
    '改造',
    '技术债',
    '接线',
    '小活',
    '新功能',
    '功能',
    '性能优化',
    '超时优化',
    '优化',
    '改进',
    '动效与美术',
    '新增',
    '删除',
    '三仓同步',
    '三仓库同步',
    '照这个改',
    '直接按上面这个绝对路径改',
  ],

  // 6) scope 维度：cross_repo > multi > single
  crossRepo: [
    '三仓',
    '三仓库',
    '变体',
    '跨仓',
    '跨工程',
    'multiagent-codex',
    'multiagent-agy',
  ],
  multiScope: [
    '结构性改造',
    '技术债',
    '多文件',
    '重构',
    '三档',
    '四块',
    '全盘修复',
    '三项',
    '三个真问题',
    '三个方向',
    '新功能',
    '性能优化',
    '四个文件',
    '按你自己的路由方案落地',
    '写盘合并',
  ],

  // 7) artifact 维度：probe / ops / copy / review / code
  ops: [
    '收尾本工程',
    '转交dsh',
    '转交 dsh',
    '日常维护',
    '裁决',
    '拆任务',
    '阶段收尾',
  ],
  copy: [
    'README',
    '文案',
    'DESCRIPTION',
    '文档重写',
    '介绍页',
    '产品介绍',
  ],
  review: [
    '审查',
    '复审',
    'Review',
    '分析',
    '评估',
    '设计任务',
    '判断',
    '路由',
    '回顾',
    '架构',
    '剪枝',
    '只给方案',
  ],

  // 8) 红线文件（仅在 io_mode === 'write' 时触发 redline=true → R2）
  redlineFiles: [
    'agent.cordis.yml',
    'views.json',
    'memory.db',
  ],

  // 9) 已知仓库名（用于统计目标仓库数，判定 cross_repo）
  knownRepos: [
    'dsh-multiagent-4n',
    'dsh-multiagent',
    'multiagent-codex',
    'multiagent-agy',
    'vscode-mcp',
    'final0017',
    '新桥',
  ],
});

// 剥离否定语境（"不要改任何文件" / "不要碰 D:/work-0/dsh-multiagent" / "不改代码" 等），避免被误判为正向写意图或跨仓目标
const NEGATED_WRITE_RE = /(?:绝对)?(?:不要|先别|别|不|禁|禁止)(?:真的)?(?:改|修改|改写|写|动|碰)[^\n，。；、）】!！]*/g;
// 剥离双重否定（"不要只出方案" / "不要只给方案" 表示必须落地执行，不是禁写）
const DOUBLE_NEG_PLAN_RE = /(?:不要|别|不)只(?:出|给)方案/g;
const COMPLETED_PAST_RE = /(?:修复|改造|修改|收口|落地|实现)完成|已修改|已修复|做了[^，。\n]{0,8}修改/g;
const DOC_WRITE_NO_CODE_RE = /(?:只写文件|写到\s*\S+\.(?:md|txt)|文档重写|重写\s*README)[^\n]*不改(?:任何)?代码|不改(?:任何)?代码[^\n]*(?:只写文件|写到\s*\S+\.(?:md|txt)|文档重写|重写\s*README)/i;

// 本地路径与代码文件名匹配（用于判断是否涉及真实文件 I/O 与路径数量）
const ABS_PATH_RE = /[A-Za-z]:[\\/][^\s'"`<>，。；、）】\]]+/g;
const REL_PATH_RE = /(?:^|[\s(`'"【（])((?:lib|test|scripts|src|docs)\/[\w.\-\/]+)/g;
const KNOWN_FILE_RE = /\b(?:store|index|providers|room-ops|ui-client|router|dsh-lead|sync-variants)\.(?:js|mjs|ts|json)\b|\b(?:README(?:\.new)?\.md|DESCRIPTION\.md|\.project-context\.md|AGENTS\.md|package\.json|state\.json|agent\.cordis\.yml|views\.json|memory\.db)\b/gi;

// 路由表（与方案 R1~R9 一一对应）
export const ROUTE_TABLE = Object.freeze({
  R1: { suggested: ['agt_qwen', 'agt_glm'], reason: 'R1: artifact=probe，极速零失败 API 通道，不占 CLI 锁' },
  R2: { suggested: ['agt_lead'], reason: 'R2: redline=true（触及红线文件写操作），交主持拦截并等人工确认' },
  R3: { suggested: ['agt_kimi', 'agt_glm'], reason: 'R3: io_mode=none 且 artifact=copy，纯文本长文起草免占 CLI 额度' },
  R4: { suggested: ['agt_qwen', 'agt_glm'], reason: 'R4: io_mode=none，纯文本轻任务走宽裕低价 API' },
  R5: { suggested: ['agt_lead'], reason: 'R5: artifact=ops，收尾/裁决/拆任务归主持专职' },
  R6: { suggested: ['agt_antigravity', 'agt_codex'], reason: 'R6: io_mode=read 且 artifact=review，需 fsRead 架构/契约审查' },
  R7: { suggested: ['agt_codex', 'agt_lead'], reason: 'R7: io_mode=read，需 fsRead 核查仓库/进度，优先更快 CLI' },
  R8: { suggested: ['agt_antigravity', 'agt_codex'], reason: 'R8: io_mode=write 且 scope!=single，跨仓/多文件改造需强边界控制' },
  R9: { suggested: ['agt_codex', 'agt_antigravity'], reason: 'R9: io_mode=write 且 scope=single，单文件写入优先 codex 省额度' },
  R0: { suggested: ['agt_lead'], reason: 'R0: 未命中 R1~R9，安全降级交 agt_lead 澄清（不默认拉起 fsWrite 成员）' },
});

function hasAny(text, keywords, { caseInsensitive = true } = {}) {
  if (!text || !keywords || !keywords.length) return false;
  const hay = caseInsensitive ? text.toLowerCase() : text;
  return keywords.some((kw) => hay.includes(caseInsensitive ? kw.toLowerCase() : kw));
}

function hasAnyPattern(text, patterns) {
  if (!text || !patterns || !patterns.length) return false;
  return patterns.some((re) => re.test(text));
}

function extractPaths(text) {
  const found = new Set();
  if (!text) return [];
  for (const m of text.matchAll(ABS_PATH_RE)) found.add(m[0].replace(/[.,:;!?]+$/, ''));
  for (const m of text.matchAll(REL_PATH_RE)) found.add(m[1].replace(/[.,:;!?]+$/, ''));
  for (const m of text.matchAll(KNOWN_FILE_RE)) found.add(m[0]);
  // 按归一化路径长度降序去重：避免 D:/.../lib/index.js 同时把 lib/index.js 与 index.js 重复计作多文件
  const sorted = [...found].sort((a, b) => b.length - a.length);
  const deduped = [];
  for (const p of sorted) {
    const norm = p.replace(/\\/g, '/').toLowerCase();
    const isSubPath = deduped.some((longer) => {
      const l = longer.replace(/\\/g, '/').toLowerCase();
      return l === norm || l.endsWith('/' + norm);
    });
    if (!isSubPath) deduped.push(p);
  }
  return deduped;
}

function countTargetRepos(cleanText) {
  const hits = new Set();
  const low = cleanText.toLowerCase();
  // 先识别最长匹配（dsh-multiagent-4n 优先于 dsh-multiagent，避免子串重复计数）
  const masked = low.replace(/dsh-multiagent-4n/g, () => {
    hits.add('dsh-multiagent-4n');
    return ' ';
  });
  for (const repo of ROUTER_KEYWORDS.knownRepos) {
    if (repo === 'dsh-multiagent-4n') continue;
    if (masked.includes(repo.toLowerCase())) hits.add(repo);
  }
  return hits.size;
}

function resolveAvailability(suggested, fallback, ctx) {
  const unavailRaw = ctx?.unavailableAgentIds;
  if (!unavailRaw) return { suggested: [...suggested], note: '' };
  const unavail = unavailRaw instanceof Set ? unavailRaw : new Set(Array.isArray(unavailRaw) ? unavailRaw : []);
  if (!unavail.size) return { suggested: [...suggested], note: '' };
  const kept = suggested.filter((id) => !unavail.has(id));
  if (kept.length > 0) {
    const promoted = kept[0] !== suggested[0] ? `（首选 ${suggested[0]} 不可用，切至备选 ${kept[0]}）` : '';
    return { suggested: kept, note: promoted };
  }
  const fbKept = fallback.filter((id) => !unavail.has(id));
  return {
    suggested: fbKept.length ? fbKept : [...fallback],
    note: '（首选与备选均不可用，回落 autoMemberIds）',
  };
}

/**
 * 纯函数任务路由器。
 * @param {string} text 任务文本（用户输入或任务标题+背景）
 * @param {object} [ctx] 外部上下文（不读文件/store）：{ project?, autoMemberIds?, unavailableAgentIds? }
 * @returns {{ dims: { io_mode: string, scope: string, artifact: string, redline: boolean }, rule: string, suggested: string[], reason: string, needsClarify: boolean, confidence: 'high'|'medium'|'low', signals: { firstLineStrong: boolean, bodyOnly: boolean, pathFallback: boolean, conflict: boolean, r0: boolean }, calibrated: false }}
 */
export function routeTask(text, ctx = {}) {
  const raw = String(text == null ? '' : text).trim();
  const fallback = Array.isArray(ctx?.autoMemberIds) && ctx.autoMemberIds.length
    ? [...ctx.autoMemberIds]
    : [...DEFAULT_FALLBACK_AGENTS];

  if (!raw) {
    const resolved = resolveAvailability(ROUTE_TABLE.R0.suggested, ROUTE_TABLE.R0.suggested, ctx);
    return {
      dims: { io_mode: 'unknown', scope: 'single', artifact: 'unknown', redline: false },
      rule: 'R0',
      suggested: resolved.suggested,
      reason: 'R0: 空输入，安全降级交 agt_lead 澄清' + resolved.note,
      needsClarify: true,
      confidence: 'low',
      signals: { firstLineStrong: false, bodyOnly: false, pathFallback: false, conflict: false, r0: true },
      calibrated: false,
    };
  }

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstLine = lines[0] || '';
  const headText = lines.slice(0, 8).join('\n').slice(0, 600);
  const cleanFirstLine = firstLine.replace(NEGATED_WRITE_RE, ' ').replace(COMPLETED_PAST_RE, ' ');
  const cleanHead = headText.replace(NEGATED_WRITE_RE, ' ').replace(COMPLETED_PAST_RE, ' ');
  const cleanFull = raw.replace(NEGATED_WRITE_RE, ' ').replace(COMPLETED_PAST_RE, ' ');

  const allPaths = extractPaths(raw);
  const targetPaths = extractPaths(cleanFull);
  const hasAnyPath = allPaths.length > 0;

  // Step 1: 识别显式约束（文档写、禁写、纯文本/无工具、真实文件读取需求）
  const isDocWriteNoCode = DOC_WRITE_NO_CODE_RE.test(firstLine) || DOC_WRITE_NO_CODE_RE.test(headText);
  const hasExplicitNoFs = hasAny(firstLine, ROUTER_KEYWORDS.noFs)
    || hasAny(headText, ['只要文本', '不要写文件', '不要调用任何工具', '只在回答里原样输出这一句', '纯讨论', '只做讨论']);
  const hasExplicitFileReadRequest = hasAny(headText, ['请你去读', '去读', '读一下', '第一行是什么', '第一行原样', '核实代码', '审查对象', '工作对象']);

  const isProbeSignal = !hasExplicitFileReadRequest && (
    hasAny(firstLine, ROUTER_KEYWORDS.probe)
    || hasAnyPattern(firstLine, ROUTER_KEYWORDS.probePatterns)
    || hasAny(headText, ['只在回答里原样输出这一句'])
  );

  // 禁写信号：若属于"只写文档、不改代码"的显式文档写任务，则不把"不改代码"视为禁写冲突
  // 先剥离"不要只出方案/不要只给方案"这类双重否定，避免误判为只给方案
  const firstForForbid = firstLine.replace(DOUBLE_NEG_PLAN_RE, ' ');
  const headForForbid = headText.replace(DOUBLE_NEG_PLAN_RE, ' ');
  const forbidKeywords = isDocWriteNoCode
    ? ROUTER_KEYWORDS.forbidWrite.filter((k) => k !== '不改代码' && k !== '不改任何代码')
    : ROUTER_KEYWORDS.forbidWrite;
  const hasForbidWrite = hasAny(firstForForbid, forbidKeywords)
    || hasAny(headForForbid, ['只读', '不要改任何文件', '不改任何文件', '不要改文件', '不改文件', '不要真的修改任何文件', '先别改代码', '别改代码', '禁写', '禁止写', '禁止改写', '只给方案']);

  // 读信号检测
  const hasReadSignalOnFirst = hasAny(firstLine, ROUTER_KEYWORDS.readSignals);
  const hasReadSignal = hasReadSignalOnFirst
    || hasAny(headText, ROUTER_KEYWORDS.readSignals)
    || hasExplicitFileReadRequest;

  // 正向写意图检测（首行优先；仅当首行是无动作信号的路径/阶段头时才下钻 headText）
  const writeKeywordsForCheck = hasForbidWrite
    ? ROUTER_KEYWORDS.writeSignals.filter((k) => k !== '优化') // 标题中"流程优化 · 只读"的"优化"是分析主题，非写指令
    : ROUTER_KEYWORDS.writeSignals;
  const hasWriteOnFirst = hasAny(cleanFirstLine, writeKeywordsForCheck);
  const isBareHeader = !hasReadSignalOnFirst && !hasWriteOnFirst && /^(?:目标文件|工作对象|【阶段)/.test(firstLine);
  const hasPositiveWrite = hasWriteOnFirst
    || (isBareHeader && hasAny(cleanHead, writeKeywordsForCheck))
    || (!hasForbidWrite && !hasExplicitNoFs && !hasReadSignalOnFirst && hasAny(cleanHead, ['照这个改', '把 dsh-multiagent', '直接按上面这个绝对路径改']));

  // Step 2: 判定 io_mode 与读写信号冲突
  let io_mode = 'unknown';
  let conflict = false;

  if (isProbeSignal) {
    io_mode = 'none';
  } else if (isDocWriteNoCode) {
    io_mode = 'write';
  } else if (hasForbidWrite && hasPositiveWrite) {
    // 信号冲突：同时出现禁写/只读与正向写意图 → 禁止猜写权限，强制降级为 read
    conflict = true;
    io_mode = 'read';
  } else if (hasExplicitNoFs && !hasExplicitFileReadRequest) {
    io_mode = 'none';
  } else if (hasForbidWrite) {
    io_mode = 'read';
  } else if (hasPositiveWrite) {
    io_mode = 'write';
  } else if (hasReadSignal || hasAnyPath) {
    io_mode = 'read';
  }

  // Step 3: 判定 scope（cross_repo > multi > single；若首行显式声明单文件则不因正文背景误抬升）
  const explicitSingleFile = /这一个文件|不要碰其他文件|只改\s*\S+\s*的\s*[\w./-]+\.(?:js|mjs|ts|md|json)|写到\s*\S+\.(?:md|txt)/.test(firstLine);
  const repoCount = countTargetRepos(cleanFull);
  // 统计目标中的独立代码/文档文件路径数（剥离否定句后的路径）
  const fileLikePaths = targetPaths.filter((p) => /\.[a-z0-9]{1,5}$/i.test(p));
  let scope = 'single';
  if (!explicitSingleFile && (hasAny(cleanFull, ROUTER_KEYWORDS.crossRepo) || repoCount >= 2)) {
    scope = 'cross_repo';
  } else if (!explicitSingleFile && (hasAny(cleanFirstLine, ROUTER_KEYWORDS.multiScope) || hasAny(cleanHead, ROUTER_KEYWORDS.multiScope) || fileLikePaths.length >= 2)) {
    scope = 'multi';
  }

  // Step 4: 判定 artifact（probe > ops > copy > review > code > unknown）
  let artifact = 'unknown';
  if (isProbeSignal) {
    artifact = 'probe';
  } else if (hasAny(firstLine, ROUTER_KEYWORDS.ops) || hasAny(headText, ['收尾本工程', '转交dsh', '转交 dsh', '日常维护'])) {
    artifact = 'ops';
  } else if (hasAny(firstLine, ROUTER_KEYWORDS.copy) || (io_mode === 'none' && hasAny(headText, ROUTER_KEYWORDS.copy))) {
    artifact = 'copy';
  } else if (io_mode !== 'write' && (hasAny(firstLine, ROUTER_KEYWORDS.review) || hasAny(headText, ['四维度审查报告', '代码 Review', '工程回顾', '作战室架构']))) {
    artifact = 'review';
  } else if (io_mode === 'write') {
    artifact = 'code';
  } else if (io_mode === 'read' && hasAny(cleanFirstLine, ROUTER_KEYWORDS.review)) {
    artifact = 'review';
  }

  // Step 5: 判定 redline（严格限定：仅当命中红线文件且 io_mode === 'write' 时为 true，防纯讨论误触）
  const mentionsRedline = hasAny(raw, ROUTER_KEYWORDS.redlineFiles);
  const redline = Boolean(mentionsRedline && io_mode === 'write');

  const dims = { io_mode, scope, artifact, redline };

  // MARK:jev-confidence — JEV 迁移：客观提取首行强命中/正文推断/纯路径兜底/冲突/R0 信号，
  // 不改变任何现有规则判定逻辑，仅输出封闭置信度分档与 calibrated=false（待 Phase 4 人工标定）。
  const isDocWriteNoCodeFirst = DOC_WRITE_NO_CODE_RE.test(firstLine);
  const hasExplicitNoFsFirst = hasAny(firstLine, ROUTER_KEYWORDS.noFs);
  const isProbeFirst = !hasExplicitFileReadRequest && (
    hasAny(firstLine, ROUTER_KEYWORDS.probe)
    || hasAnyPattern(firstLine, ROUTER_KEYWORDS.probePatterns)
  );
  const hasForbidFirst = hasAny(firstForForbid, forbidKeywords);
  const hasOpsFirst = hasAny(firstLine, ROUTER_KEYWORDS.ops);
  const firstLineStrong = Boolean(
    isProbeFirst || isDocWriteNoCodeFirst || hasExplicitNoFsFirst || hasForbidFirst || hasWriteOnFirst || hasReadSignalOnFirst || hasOpsFirst
  );
  const pathFallback = Boolean(
    !conflict && io_mode === 'read' && hasAnyPath && !hasReadSignal && !hasForbidWrite && !hasPositiveWrite && !isProbeSignal && !hasExplicitNoFs
  );

  // Step 6: 信号冲突优先拦截（降级 read 并交主持反问确认）
  if (conflict) {
    const resolved = resolveAvailability(['agt_lead'], ['agt_lead'], ctx);
    return {
      dims,
      rule: 'R7',
      suggested: resolved.suggested,
      reason: '读写信号冲突：禁止猜写权限，已降级 io_mode=read 并交 agt_lead 确认' + resolved.note,
      needsClarify: true,
      confidence: 'low',
      signals: {
        firstLineStrong,
        bodyOnly: false,
        pathFallback: false,
        conflict: true,
        r0: false,
      },
      calibrated: false,
    };
  }

  // Step 7: 按 R1 → R9 首条命中，否则回落 R0
  let rule = 'R0';
  if (dims.artifact === 'probe') rule = 'R1';
  else if (dims.redline === true) rule = 'R2';
  else if (dims.io_mode === 'none' && dims.artifact === 'copy') rule = 'R3';
  else if (dims.io_mode === 'none') rule = 'R4';
  else if (dims.artifact === 'ops') rule = 'R5';
  else if (dims.io_mode === 'read' && dims.artifact === 'review') rule = 'R6';
  else if (dims.io_mode === 'read') rule = 'R7';
  else if (dims.io_mode === 'write' && dims.scope !== 'single') rule = 'R8';
  else if (dims.io_mode === 'write' && dims.scope === 'single') rule = 'R9';

  const entry = ROUTE_TABLE[rule];
  // MARK:r0-safe-downgrade — R0 未命中不得回落 autoMemberIds（防止默认拉起带 fsWrite 的成员），固定走 ROUTE_TABLE.R0（仅 agt_lead）并标 needsClarify=true。
  const baseSuggested = entry.suggested;
  const resolved = resolveAvailability(baseSuggested, rule === 'R0' ? ROUTE_TABLE.R0.suggested : fallback, ctx);
  const isR0 = rule === 'R0';
  const effectivePathFallback = !isR0 && pathFallback;
  const bodyOnly = Boolean(!isR0 && !effectivePathFallback && !firstLineStrong);
  const confidence = (isR0 || effectivePathFallback) ? 'low' : (firstLineStrong ? 'high' : 'medium');

  return {
    dims,
    rule,
    suggested: resolved.suggested,
    reason: entry.reason + resolved.note,
    needsClarify: isR0,
    confidence,
    signals: {
      firstLineStrong,
      bodyOnly,
      pathFallback: effectivePathFallback,
      conflict: false,
      r0: isR0,
    },
    calibrated: false,
  };
}

(() => {
  if (window.__DSH_MULTIAGENT__) return;
  window.__DSH_MULTIAGENT__ = true;

  const start = () => {
  const host = document.createElement('div');
  host.id = 'dsh-multiagent-host';
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });

  const css = `
    :host {
      all: initial;
      /* MARK:bridge-skin — 深色科技风视觉系统（深蓝紫装甲底 + 青蓝辉光描边 + 橙金强调 + 舷窗天光层次） */
      /* MARK:hud-type — 硬朗黑体 HUD 字体栈 + 等宽数字 + 亮边外发光 */
      --font-hud: 'HarmonyOS Sans SC', 'Source Han Sans SC', 'Microsoft YaHei UI', sans-serif;
      --font-mono: 'JetBrains Mono', 'Cascadia Mono', Consolas, ui-monospace, monospace;
      --c-void: #0B1024;
      --c-bg: #161F3E;
      --c-bg2: #212D58;
      --c-bg3: #111830;
      --c-glow: #3FD8F0;
      --c-glow-hi: #9CF4FF;
      --c-glow-dim: rgba(63,216,240,.42);
      --c-amber: #FF9A3C;
      --c-amber-hi: #FFD196;
      --c-danger: #FF5566;
      --c-text: #EEF5FF;
      --c-muted: #8BA0C4;
      --cut-sm: polygon(0 8px,8px 0,calc(100% - 8px) 0,100% 8px,100% calc(100% - 8px),calc(100% - 8px) 100%,8px 100%,0 calc(100% - 8px));
      --cut-md: polygon(0 12px,12px 0,calc(100% - 12px) 0,100% 12px,100% calc(100% - 12px),calc(100% - 12px) 100%,12px 100%,0 calc(100% - 12px));
      --cut-md-in: polygon(0 11px,11px 0,calc(100% - 11px) 0,100% 11px,100% calc(100% - 11px),calc(100% - 11px) 100%,11px 100%,0 calc(100% - 11px));
      --cut-lg: polygon(0 14px,14px 0,calc(100% - 14px) 0,100% 14px,100% calc(100% - 14px),calc(100% - 14px) 100%,14px 100%,0 calc(100% - 14px));
      --hex: polygon(50% 0,100% 25%,100% 75%,50% 100%,0 75%,0 25%);
      --slant-l: polygon(16px 0,100% 0,100% 100%,0 100%);
      --slant-banner: polygon(24px 0,100% 0,100% 100%,0 100%);
      --slant-btn: polygon(10px 0,100% 0,calc(100% - 10px) 100%,0 100%);
    }

    /* MARK:legacy-geometry — 深色科技风几何体系：正六边形蜂巢、斜切四角玻璃面板、左斜切梯形条、青蓝外发光 */
    /* MARK:btn-breath — 三层级错峰呼吸（2s 状态点 / 3s 在线六边形 / 4s 主控件辉光）+ 2px 沉稳浮动 + 面板展开 */
    /* MARK:anim-frames — 原来每层只有 3 个关键帧（0/50/100），视觉上有台阶感。
       补到 5 帧并让上升段比下降段快一点，像真的呼吸而不是原地闪烁。 */
    @keyframes breath-a {
      0%, 100% { opacity: .76; }
      35% { opacity: .95; }
      50% { opacity: 1; }
      70% { opacity: .91; }
    }
    @keyframes breath-b {
      0%, 100% { opacity: .78; box-shadow: 0 0 4px var(--c-glow); }
      35% { opacity: .96; box-shadow: 0 0 10px var(--c-glow); }
      50% { opacity: 1; box-shadow: 0 0 14px var(--c-glow-hi); }
      70% { opacity: .9; box-shadow: 0 0 8px var(--c-glow); }
    }
    @keyframes breath-c {
      /* MARK:breath-c-opacity — 只驱动 opacity。这个动画挂在带 clip-path 的按钮上，
         box-shadow（无论 inset 还是外扩）都会被斜切裁掉，所以发光交给静态 drop-shadow。 */
      0%, 100% { opacity: .76; }
      35% { opacity: .9; }
      50% { opacity: 1; }
      70% { opacity: .84; }
    }
    @keyframes breath-core {
      0%, 100% { opacity: .42; transform: scale(.94); }
      35% { opacity: .78; transform: scale(1.04); }
      50% { opacity: .92; transform: scale(1.08); }
      70% { opacity: .66; transform: scale(1.01); }
    }
    @keyframes hex-ring-breath {
      0%, 100% { opacity: .34; transform: scale(.97); }
      35% { opacity: .76; transform: scale(1.04); }
      50% { opacity: .92; transform: scale(1.07); }
      70% { opacity: .64; transform: scale(1.02); }
    }
    @keyframes head-sweep {
      0% { opacity: 0; transform: translateX(-140%) skewX(-24deg); }
      14% { opacity: .85; }
      52% { opacity: .65; }
      72% { opacity: 0; transform: translateX(380%) skewX(-24deg); }
      100% { opacity: 0; transform: translateX(380%) skewX(-24deg); }
    }
    @keyframes panel-in {
      from { opacity: 0; transform: translateY(8px) scale(.99); }
      to { opacity: 1; transform: none; }
    }

    .fab {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      display: inline-flex; align-items: center; justify-content: center; gap: 7px; box-sizing: border-box;
      height: 44px; padding: 0 24px;
      border: 0; overflow: hidden;
      clip-path: var(--slant-btn);
      background: linear-gradient(180deg, #3BC4E8 0%, #1E75A8 56%, #134B74 100%);
      color: var(--c-text);
      font: 700 14px/1.2 var(--font-hud);
      letter-spacing: .1em;
      cursor: pointer;
      box-shadow: 0 0 0 1px rgba(148,242,255,.7) inset, 0 1px 0 rgba(220,252,255,.55) inset, 0 -2px 0 rgba(63,216,240,.45) inset;
      text-shadow: 0 1px 3px rgba(6,14,30,.85);
      will-change: opacity, transform;
      /* MARK:fab-breath-fix — clip-path 会裁掉 inset 阴影，所以外发光用静态 drop-shadow
         （只计算一次，不参与动画就不重绘），呼吸只驱动 opacity。 */
      filter: drop-shadow(0 0 10px rgba(63,216,240,.38));
      animation: breath-c 4s ease-in-out infinite;
      transition: transform .18s cubic-bezier(.25,.9,.35,1), background .22s ease-out, box-shadow .22s ease-out, opacity .6s ease-in-out;
    }
    .fab::after {
      content: ''; position: absolute; inset: -6px; pointer-events: none;
      background: radial-gradient(circle at 50% 45%, rgba(164,246,255,.45) 0%, rgba(63,216,240,.16) 45%, transparent 72%);
      opacity: 0; transform: scale(.55);
      will-change: opacity, transform;
      transition: opacity .22s ease-out, transform .26s cubic-bezier(.22,.9,.28,1);
    }
    .fab:hover {
      background: linear-gradient(180deg, #54DCF8 0%, #2689C2 56%, #185D8D 100%);
      box-shadow: 0 0 0 1.5px var(--c-glow-hi) inset, 0 1px 0 rgba(255,255,255,.78) inset, 0 -2px 0 var(--c-amber) inset, 0 0 22px rgba(63,216,240,.72) inset;
      transform: translateY(-2px);
    }
    .fab:hover::after { opacity: 1; transform: scale(1.18); }
    .fab:active { transform: translateY(0); }

    .panel {
      position: fixed; z-index: 2147483001;
      right: 16px; bottom: 72px;
      width: min(1020px, calc(100vw - 32px));
      height: min(720px, calc(100vh - 96px));
      display: none; flex-direction: column;
      background:
        linear-gradient(135deg, rgba(63,216,240,.11) 0%, transparent 26%, transparent 74%, rgba(255,154,60,.06) 100%),
        radial-gradient(120% 90% at 50% 0%, #243366 0%, #161F3E 46%, #0B1024 100%);
      color: var(--c-text);
      border: 1.5px solid rgba(92,226,248,.56);
      clip-path: var(--cut-lg);
      box-shadow:
        0 0 0 1px rgba(156,244,255,.28) inset,
        0 1px 0 rgba(200,248,255,.52) inset,
        0 -2px 0 rgba(8,14,32,.78) inset,
        0 0 32px rgba(63,216,240,.22) inset;
      overflow: hidden;
      font: 13.5px/1.65 var(--font-hud);
    }
    .panel.open {
      display: flex;
      animation: panel-in .28s cubic-bezier(.22,.9,.28,1);
    }

    /* 顶部状态栏（44px）：对应老舰桥 80级 ID + 分段能量条 + 右侧斜切资源位 */
    .head {
      order: 1;
      display: flex; align-items: center; gap: 10px;
      height: 44px; min-height: 44px; padding: 0 16px;
      border-bottom: 1.5px solid rgba(92,226,248,.5);
      background: linear-gradient(180deg, rgba(42,62,114,.95) 0%, rgba(22,33,66,.97) 58%, rgba(16,24,50,.98) 100%);
      box-shadow: 0 1px 0 rgba(176,244,255,.38) inset, 0 -1px 0 rgba(63,216,240,.22) inset, 0 2px 16px rgba(63,216,240,.16);
      position: relative; z-index: 4; overflow: hidden;
    }
    .head::after {
      content: ''; position: absolute; top: 0; bottom: 0; left: 0; width: 34%;
      pointer-events: none; z-index: 1;
      background: linear-gradient(90deg, transparent 0%, rgba(63,216,240,.08) 25%, rgba(180,248,255,.24) 50%, rgba(255,190,118,.12) 66%, transparent 100%);
      will-change: transform, opacity;
      animation: head-sweep 6.8s ease-in-out infinite;
    }
    .head > * { position: relative; z-index: 2; }
    .brand {
      display: flex; align-items: center; gap: 10px; margin-right: auto; min-width: 0;
    }
    .brand-gem {
      color: var(--c-glow-hi); font-size: 14px; line-height: 1;
      text-shadow: 0 0 10px rgba(63,216,240,.9);
    }
    .brand-stack { display: flex; flex-direction: column; gap: 3px; }
    .title {
      font-family: var(--font-hud);
      font-weight: 800; font-size: 14.5px; line-height: 1.15;
      color: #F4FAFF; letter-spacing: .12em;
      -webkit-text-stroke: .55px rgba(8,14,32,.88);
      paint-order: stroke fill;
      text-shadow: 0 1px 0 rgba(6,12,28,.9), 0 0 10px rgba(63,216,240,.52);
    }
    .brand-bars { display: flex; gap: 3px; align-items: center; }
    .brand-bars i {
      display: block; width: 16px; height: 3px;
      background: var(--c-glow); opacity: .82;
      box-shadow: 0 0 6px rgba(63,216,240,.55);
      transform: skewX(-24deg);
    }
    .brand-bars i:nth-child(4), .brand-bars i:nth-child(5) { opacity: .28; box-shadow: none; }

    .iconbtn {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px; box-sizing: border-box;
      /* MARK:btn-bigger — 顶部刷新/收起也放大，28 → 36 */
      height: 36px; padding: 0 18px;
      border: 0;
      clip-path: var(--slant-btn);
      background: linear-gradient(180deg, rgba(46,66,116,.94), rgba(22,34,66,.96));
      color: var(--c-text);
      font: 700 12px/1 var(--font-hud); letter-spacing: .06em; white-space: nowrap;
      cursor: pointer;
      box-shadow: 0 0 0 1px var(--c-glow-dim) inset, 0 1px 0 rgba(164,244,255,.32) inset, 0 0 10px rgba(63,216,240,.18) inset;
      transition: transform .18s cubic-bezier(.25,.9,.35,1), box-shadow .18s ease-out, opacity .18s ease-out;
    }
    .iconbtn:hover {
      background: linear-gradient(180deg, rgba(62,92,152,.97), rgba(28,46,86,.98));
      box-shadow: 0 0 0 1.5px var(--c-glow-hi) inset, 0 1px 0 rgba(220,252,255,.65) inset, 0 0 16px rgba(63,216,240,.46) inset;
      transform: translateY(-2px);
    }
    .iconbtn:active { transform: translateY(0); }
    /* MARK:needs-you-badge — 面板顶部「需要你」角标样式，复用 .iconbtn 36px 高度与斜切体系，不破坏顶栏布局 */
    .iconbtn.needs-you-btn {
      background: linear-gradient(180deg, rgba(188,92,30,.95), rgba(118,46,24,.97));
      color: #FFF5E6;
      box-shadow: 0 0 0 1px var(--c-amber) inset, 0 1px 0 rgba(255,224,180,.48) inset, 0 0 14px rgba(255,154,60,.34) inset;
    }
    .iconbtn.needs-you-btn:hover {
      background: linear-gradient(180deg, rgba(214,108,38,.98), rgba(142,56,28,.98));
      box-shadow: 0 0 0 1.5px var(--c-amber-hi) inset, 0 1px 0 rgba(255,238,210,.7) inset, 0 0 18px rgba(255,154,60,.52) inset;
    }
    .iconbtn.needs-you-btn.active {
      background: linear-gradient(180deg, rgba(210,72,93,.96), rgba(132,34,52,.98));
      box-shadow: 0 0 0 1.5px #FFC8D0 inset, 0 1px 0 rgba(255,232,236,.65) inset, 0 0 18px rgba(255,85,102,.52) inset;
    }

    /* 底部次级入口栏（48px）：对应老舰桥 好友 / 聊天 / 舰团 / 家园 左斜切玻璃入口 */
    .tabs {
      order: 3;
      display: flex; align-items: center; gap: 8px;
      min-height: 48px; padding: 6px 16px;
      border-top: 1.5px solid var(--c-glow-dim);
      background: linear-gradient(180deg, rgba(22,32,62,.95) 0%, rgba(12,18,38,.98) 100%);
      box-shadow: 0 1px 0 rgba(148,242,255,.18) inset, 0 -2px 14px rgba(63,216,240,.12);
      flex-wrap: wrap;
      position: relative; z-index: 4;
    }
    .tab {
      display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
      height: 34px; padding: 0 18px;
      border: 0;
      clip-path: var(--slant-btn);
      background: linear-gradient(180deg, rgba(38,54,96,.82), rgba(20,30,58,.9));
      color: var(--c-muted);
      font: 700 12.5px/1 var(--font-hud); letter-spacing: .07em;
      cursor: pointer;
      box-shadow: 0 0 0 1px rgba(63,216,240,.24) inset, 0 1px 0 rgba(148,242,255,.18) inset;
      transition: transform .18s cubic-bezier(.25,.9,.35,1), opacity .18s ease-out, box-shadow .18s ease-out;
    }
    .tab:hover {
      background: linear-gradient(180deg, rgba(52,78,136,.94), rgba(26,42,80,.97));
      color: #FFFFFF;
      box-shadow: 0 0 0 1.5px var(--c-glow-hi) inset, 0 1px 0 rgba(210,250,255,.55) inset, 0 0 14px rgba(63,216,240,.42) inset;
      transform: translateY(-2px);
    }
    .tab:active { transform: translateY(0); }
    .tab.active {
      background: linear-gradient(180deg, rgba(64,142,194,.96), rgba(30,68,114,.97));
      color: #FFFFFF;
      box-shadow: 0 0 0 1.5px var(--c-glow-hi) inset, 0 1px 0 rgba(230,252,255,.72) inset, 0 -2px 0 rgba(255,154,60,.55) inset, 0 0 18px rgba(63,216,240,.52) inset;
      text-shadow: 0 0 8px rgba(63,216,240,.7);
    }
    .tab-more { color: var(--c-amber); }
    .tab-more.active {
      color: #FFF4E6;
      box-shadow: 0 0 0 1.5px #FFD19E inset, 0 1px 0 rgba(255,235,204,.65) inset, 0 0 16px rgba(255,154,60,.48) inset;
    }
    #tab-extra { display: contents; }

    /* 主内容视口：蜂巢收起态不占布局空间 */
    .body {
      order: 2;
      flex: 1; min-height: 0; overflow: auto;
      padding: 14px 16px;
      background: transparent;
      display: flex; flex-direction: column;
    }

    /* 斜切四角玻璃卡片通用壳层（内描边 1px 亮线 + 内侧微光玻璃厚度） */
    .card, .item, .lane, .task {
      position: relative;
      clip-path: var(--cut-md);
      background: linear-gradient(180deg, rgba(148,242,255,.56) 0%, rgba(63,216,240,.36) 55%, rgba(44,132,188,.42) 100%);
      padding: 1.5px;
    }
    .card > .in, .item > .in {
      position: relative; z-index: 1;
    }
    .card::before, .item::before, .lane::before, .task::before {
      content: ''; position: absolute; inset: 1.5px; z-index: 0; pointer-events: none;
      clip-path: var(--cut-md-in);
      background:
        linear-gradient(180deg, rgba(128,224,255,.12) 0%, transparent 24%),
        linear-gradient(180deg, rgba(42,60,108,.94) 0%, rgba(22,32,64,.96) 62%, rgba(16,24,48,.98) 100%);
      box-shadow:
        0 1px 0 rgba(180,246,255,.38) inset,
        0 0 0 1px rgba(148,242,255,.16) inset,
        0 0 18px rgba(63,216,240,.14) inset,
        0 -2px 8px rgba(6,10,24,.48) inset;
    }
    .card > *, .item > *, .lane > *, .task > * { position: relative; z-index: 1; }
    .card { padding: 14px 16px; }
    .item { padding: 14px 16px; transition: transform .18s cubic-bezier(.25,.9,.35,1), opacity .18s ease-out, box-shadow .18s ease-out; }
    .item:hover {
      background: linear-gradient(180deg, #B4F8FF 0%, var(--c-glow) 60%, rgba(255,154,60,.72) 100%);
      transform: translateY(-2px) scale(1.012);
    }
    .item:hover::before {
      box-shadow:
        0 1px 0 rgba(216,252,255,.58) inset,
        0 0 0 1px rgba(156,244,255,.34) inset,
        0 0 22px rgba(63,216,240,.26) inset;
    }

    .grid { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); gap: 10px; margin-bottom: 14px; }
    .k { font-family: var(--font-hud); color: var(--c-muted); font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .09em; }
    .v {
      font-family: var(--font-mono);
      font-size: 22px; font-weight: 700; margin-top: 2px;
      color: var(--c-text); font-variant-numeric: tabular-nums;
      text-shadow: 0 0 10px rgba(63,216,240,.38);
    }
    .num { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }

    .row { display: flex; gap: 10px; align-items: center; }
    .col { flex: 1; min-width: 0; }
    .section {
      margin: 14px 0 8px;
      font-family: var(--font-hud);
      color: var(--c-amber); font-size: 11.5px; font-weight: 700;
      text-transform: uppercase; letter-spacing: .12em;
      display: flex; align-items: center; gap: 8px;
    }
    .section::before {
      content: '❖'; color: var(--c-glow); font-size: 10px;
      text-shadow: 0 0 8px var(--c-glow);
    }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item strong { font-family: var(--font-hud); color: var(--c-text); font-size: 13.5px; letter-spacing: .04em; }
    .muted { color: var(--c-muted); font-size: 12.5px; line-height: 1.6; }
    .stat-corner {
      float: right; font-family: var(--font-mono); font-size: 10.5px; color: var(--c-muted); opacity: .72;
      font-variant-numeric: tabular-nums;
    }
    .tier-badge {
      position: absolute; right: 12px; bottom: 8px;
      font-family: var(--font-mono);
      font-size: 9px; color: var(--c-muted); opacity: .55; letter-spacing: .04em;
    }

    /* 折叠块（默认收起：失败详情 / 提案说明 / 阶段描述） */
    details.fold { margin-top: 6px; }
    details.fold summary {
      cursor: pointer; list-style: none; display: inline-flex; align-items: center; gap: 5px;
      font-family: var(--font-hud); font-size: 11.5px; color: var(--c-muted); letter-spacing: .05em;
      padding: 2px 8px;
      clip-path: var(--slant-btn);
      background: rgba(16,22,42,.72);
      transition: color .18s ease-out, background .18s ease-out;
    }
    details.fold summary::-webkit-details-marker { display: none; }
    details.fold summary::before { content: '▸'; color: var(--c-glow); font-size: 10px; }
    details.fold[open] summary::before { content: '▾'; }
    details.fold summary:hover { color: var(--c-text); background: rgba(34,50,90,.85); }
    details.fold .fold-body {
      margin-top: 6px; padding: 8px 12px;
      background: rgba(10,14,30,.68);
      border-left: 2px solid var(--c-glow-dim);
      color: var(--c-muted); font-size: 12px; line-height: 1.6;
      white-space: pre-wrap; word-break: break-word;
    }

    /* 斜切平行四边形标签（禁用圆角胶囊） */
    .pill {
      display: inline-flex; align-items: center;
      padding: 2px 10px;
      clip-path: polygon(6px 0,100% 0,calc(100% - 6px) 100%,0 100%);
      background: rgba(36,56,102,.92);
      box-shadow: 0 0 0 1px var(--c-glow-dim) inset;
      color: var(--c-text);
      font-family: var(--font-hud);
      font-size: 11px; font-weight: 700; line-height: 1.4;
      margin-right: 6px; letter-spacing: .05em;
    }
    .pill.P0 { background: rgba(156,42,58,.92); box-shadow: 0 0 0 1px var(--c-danger) inset; color: #FFF0F2; }
    .pill.P1 { background: rgba(148,90,26,.92); box-shadow: 0 0 0 1px var(--c-amber) inset; color: #FFF5E6; }
    .pill.pending { background: rgba(148,90,26,.92); box-shadow: 0 0 0 1px var(--c-amber) inset; color: #FFF5E6; }

    /* 看板 */
    .board { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 10px; }
    .lane { min-height: 180px; padding: 12px; background: rgba(63,216,240,.25); }
    .lane::before { background: rgba(16,22,42,.92); }
    .lane h4 {
      margin: 0 0 10px; font-family: var(--font-hud); font-size: 11.5px; font-weight: 700;
      color: var(--c-glow); text-transform: uppercase; letter-spacing: .09em;
    }
    .task {
      padding: 10px 12px; margin-bottom: 8px; cursor: pointer;
      clip-path: var(--cut-sm);
      transition: transform .18s cubic-bezier(.25,.9,.35,1), opacity .18s ease-out, box-shadow .18s ease-out;
    }
    .task::before {
      clip-path: var(--cut-sm);
      background: linear-gradient(180deg, rgba(44,64,114,.95), rgba(22,34,66,.97));
      box-shadow: 0 1px 0 rgba(164,244,255,.32) inset, 0 0 14px rgba(63,216,240,.12) inset;
    }
    .task:hover {
      background: linear-gradient(180deg, #B4F8FF 0%, var(--c-glow) 100%);
      transform: translateY(-2px) scale(1.012);
    }
    .task:hover::before {
      box-shadow: 0 1px 0 rgba(216,252,255,.55) inset, 0 0 18px rgba(63,216,240,.28) inset;
    }
    .task:active { transform: translateY(0); }
    .task .tt { font-family: var(--font-hud); font-weight: 700; color: var(--c-text); font-size: 13px; line-height: 1.45; }
    .task .meta { color: var(--c-muted); font-size: 11.5px; margin-top: 6px; line-height: 1.45; }

    /* 按钮：斜切战术按钮，主按钮 4s 辉光呼吸 + 悬停辉光扩散 */
    .btn {
      position: relative; overflow: hidden;
      display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
      /* MARK:btn-bigger — 用户反馈按钮偏小，36/12.5 → 44/13.5，左右留白也放宽 */
      height: 44px; padding: 0 24px;
      border: 0;
      clip-path: var(--slant-btn);
      font: 700 13.5px/1.2 var(--font-hud); letter-spacing: .07em;
      color: var(--c-text); cursor: pointer;
      background: linear-gradient(180deg, #2E4174, #182548 62%, #111A32);
      box-shadow: 0 0 0 1px var(--c-glow-dim) inset, 0 1px 0 rgba(164,244,255,.28) inset, 0 0 10px rgba(63,216,240,.18) inset;
      text-shadow: 0 1px 2px rgba(6,10,24,.75);
      /* MARK:breath-c-opacity — 普通按钮也给一层基础辉光 */
      filter: drop-shadow(0 0 6px rgba(63,216,240,.18));
      /* MARK:btn-transition-fix — hover 改的是 background 渐变，过渡里没有它就硬切。 */
      transition: transform .18s cubic-bezier(.25,.9,.35,1), background .22s ease-out, box-shadow .22s ease-out, opacity .2s ease-out;
    }
    .btn:hover:not(:disabled) {
      background: linear-gradient(180deg, #3C5696, #223566 62%, #162446);
      box-shadow: 0 0 0 1.5px var(--c-glow-hi) inset, 0 1px 0 rgba(218,252,255,.6) inset, 0 0 18px rgba(63,216,240,.46) inset;
      color: #FFFFFF;
      transform: translateY(-2px);
    }
    .btn:active:not(:disabled) { transform: translateY(0); }
    .btn.primary {
      height: 46px;
      background: linear-gradient(180deg, #42CEE8 0%, #207FB5 56%, #154F7C 100%);
      box-shadow: 0 0 0 1px var(--c-glow-hi) inset, 0 1px 0 rgba(224,252,255,.6) inset, 0 -2px 0 rgba(12,42,74,.6) inset;
      color: #FFFFFF; font-weight: 700;
      will-change: opacity, box-shadow, transform;
      /* MARK:breath-c-opacity — 静态外发光（不参与动画，故不重绘） */
      filter: drop-shadow(0 0 12px rgba(63,216,240,.34));
      animation: breath-c 4s ease-in-out infinite;
    }
    .btn.primary::after {
      content: ''; position: absolute; inset: -8px; pointer-events: none;
      background: radial-gradient(circle at 50% 45%, rgba(186,250,255,.46) 0%, rgba(63,216,240,.18) 44%, transparent 72%);
      opacity: 0; transform: scale(.5);
      will-change: opacity, transform;
      transition: opacity .22s ease-out, transform .26s cubic-bezier(.22,.9,.28,1);
    }
    .btn.primary:hover:not(:disabled) {
      background: linear-gradient(180deg, #5CE0FA 0%, #2894CE 56%, #1B6296 100%);
      box-shadow: 0 0 0 1.5px #D8FBFF inset, 0 1px 0 rgba(255,255,255,.8) inset, 0 -2px 0 var(--c-amber) inset, 0 0 24px rgba(63,216,240,.72) inset;
      transform: translateY(-2px);
    }
    .btn.primary:hover:not(:disabled)::after { opacity: 1; transform: scale(1.2); }
    .btn.danger {
      background: linear-gradient(180deg, #D2485D 0%, #92283A 62%, #6C1C2A 100%);
      box-shadow: 0 0 0 1px rgba(255,112,130,.72) inset, 0 1px 0 rgba(255,204,212,.45) inset;
      color: #FFFFFF;
    }
    .btn.danger:hover:not(:disabled) {
      background: linear-gradient(180deg, #E85A70 0%, #AA3246 62%, #7E2232 100%);
      box-shadow: 0 0 0 1.5px #FFC8D0 inset, 0 1px 0 rgba(255,232,236,.65) inset, 0 0 18px rgba(255,85,102,.55) inset;
      transform: translateY(-2px);
    }
    .btn:disabled, .btn:disabled:hover, .btn:disabled:active {
      opacity: .38; animation: none; transform: none; cursor: not-allowed;
    }

    /* 输入控件：左斜切凹陷玻璃 */
    input, textarea, select {
      width: 100%; box-sizing: border-box;
      background: var(--c-bg3);
      border: 1.5px solid var(--c-glow-dim);
      color: var(--c-text);
      clip-path: var(--slant-l);
      padding: 10px 14px 10px 22px;
      font: 13.5px/1.5 var(--font-hud);
      box-shadow: 0 2px 10px rgba(6,10,24,.6) inset;
      transition: border-color .18s ease-out, box-shadow .18s ease-out;
    }
    input:not([type="checkbox"]), select { height: 40px; padding: 0 14px 0 20px; }
    input[type="checkbox"] {
      width: 16px; height: 16px; min-height: 0; padding: 0; clip-path: none;
      accent-color: var(--c-glow); cursor: pointer;
    }
    select optgroup { background: var(--c-bg3); color: var(--c-glow); font-weight: 700; }
    select option { background: var(--c-bg2); color: var(--c-text); font-weight: 500; }
    textarea { min-height: 76px; resize: vertical; }
    input:focus, textarea:focus, select:focus {
      outline: none;
      border-color: var(--c-glow-hi);
      box-shadow: 0 2px 10px rgba(6,10,24,.6) inset, 0 0 14px rgba(63,216,240,.42);
    }
    input::placeholder, textarea::placeholder { color: var(--c-muted); opacity: .72; }

    label { display: block; font-family: var(--font-hud); color: var(--c-muted); font-size: 12px; font-weight: 700; margin: 10px 0 5px; letter-spacing: .06em; }
    .form { display: grid; grid-template-columns: 1fr 1fr; gap: 0 12px; }
    .form .full { grid-column: 1 / -1; }
    .formbar { display: flex; gap: 10px; justify-content: flex-end; margin-top: 12px; }

    /* 弹窗：斜切四角浮层 */
    .modal {
      position: absolute; inset: 0; z-index: 30;
      background: rgba(6,10,24,.78);
      backdrop-filter: blur(4px);
      display: none; align-items: center; justify-content: center;
      padding: 16px;
    }
    .modal.open { display: flex; }
    .modal .box {
      width: min(580px, 100%); max-height: 100%; overflow: auto;
      background: linear-gradient(180deg, rgba(42,60,110,.96) 0%, rgba(18,26,54,.98) 100%);
      border: 1.5px solid var(--c-glow);
      clip-path: var(--cut-md);
      padding: 18px 20px;
      box-shadow:
        0 1px 0 rgba(184,246,255,.5) inset,
        0 0 0 1px rgba(148,242,255,.26) inset,
        0 0 28px rgba(63,216,240,.22) inset,
        0 18px 46px rgba(4,8,20,.8);
      animation: panel-in .28s cubic-bezier(.22,.9,.28,1);
    }
    .modal .box h3 {
      margin: 0 0 12px; font-family: var(--font-hud); font-size: 15px; font-weight: 800; color: var(--c-text);
      letter-spacing: .08em; text-shadow: 0 0 8px rgba(63,216,240,.4);
    }

    .pre {
      white-space: pre-wrap; word-break: break-word;
      background: var(--c-bg3);
      border: 1px solid var(--c-glow-dim);
      clip-path: var(--cut-sm);
      padding: 12px 14px;
      color: var(--c-text);
      max-height: 220px; overflow: auto;
      font: 12.5px/1.6 ui-monospace,Consolas,monospace;
    }
    /* 提示条：左斜切活动横幅风格 */
    .notice {
      margin: 0 0 10px; padding: 9px 16px 9px 28px;
      clip-path: var(--slant-banner);
      background: linear-gradient(90deg, rgba(38,88,136,.92) 0%, rgba(24,42,82,.94) 100%);
      color: var(--c-text);
      border-left: 3px solid var(--c-glow);
      box-shadow: 0 0 0 1px var(--c-glow-dim) inset;
      font-size: 12.5px; line-height: 1.5;
      white-space: pre-wrap;
    }
    .notice.err {
      background: linear-gradient(90deg, rgba(124,34,50,.94) 0%, rgba(68,20,34,.96) 100%);
      border-left-color: var(--c-danger);
      box-shadow: 0 0 0 1px rgba(255,85,102,.55) inset;
      color: #FFE6EA;
    }
    .empty { color: var(--c-muted); padding: 28px 12px; text-align: center; font-size: 13px; letter-spacing: .04em; opacity: .82; }
    .checks { display: flex; flex-wrap: wrap; gap: 8px 14px; }
    .checks label { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--c-text); font-size: 12.5px; font-weight: 500; }

    /* ===== 作战会议室主结构（对应老舰桥：顶 HUD + 左成员六边形列 + 中间对话视口 + 底斜切输入栏） ===== */
    .room {
      display: flex; flex-direction: column; gap: 10px;
      flex: 1; min-height: 0;
    }
    .bridge-hud {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 6px 14px 6px 20px;
      clip-path: var(--slant-l);
      background: linear-gradient(90deg, rgba(30,44,82,.88), rgba(16,24,48,.92));
      box-shadow: 0 0 0 1px var(--c-glow-dim) inset;
    }
    .hud-left, .hud-right { display: flex; align-items: center; gap: 10px; }
    .hud-online {
      display: inline-flex; align-items: center; gap: 7px;
      font-family: var(--font-hud);
      font-size: 12px; font-weight: 700; color: var(--c-text); letter-spacing: .05em;
    }
    .hud-dot {
      width: 7px; height: 7px;
      background: var(--c-glow);
      transform: rotate(45deg);
      will-change: opacity, box-shadow;
      animation: breath-b 2s ease-in-out infinite;
    }
    .hud-select {
      width: auto; min-width: 108px; height: 28px !important;
      padding: 0 12px 0 16px !important;
      font-size: 12px; font-weight: 700;
      background: rgba(16,22,42,.88);
      border: 1px solid var(--c-glow-dim);
      color: var(--c-text);
    }
    /* MARK:newproject-inline — 复用 .iconbtn 体系、与 .hud-select 等高（28px），在会议室顶栏工程选择器旁提供一键新建工程入口 */
    .iconbtn.hud-add {
      height: 28px; padding: 0 11px;
      font-size: 14px; line-height: 1;
    }
    .hud-pending {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 12px;
      clip-path: var(--slant-btn);
      background: rgba(24,34,64,.88);
      box-shadow: 0 0 0 1px rgba(130,150,184,.32) inset;
      color: var(--c-muted); font-family: var(--font-hud); font-size: 11.5px; font-weight: 700;
    }
    .hud-pending.has {
      background: rgba(136,76,20,.42);
      box-shadow: 0 0 0 1px var(--c-amber) inset, 0 0 10px rgba(255,154,60,.25);
      color: var(--c-amber);
    }
    .hud-tier {
      width: auto; min-width: 86px; height: 24px !important;
      padding: 0 8px 0 12px !important;
      font-family: var(--font-mono);
      font-size: 10px; color: var(--c-muted);
      opacity: .55; background: rgba(10,14,30,.72);
      border: 1px solid rgba(130,150,184,.25);
      transition: opacity .18s ease-out, border-color .18s ease-out;
    }
    .hud-tier:hover, .hud-tier:focus { opacity: 1; border-color: var(--c-glow-hi); color: var(--c-text); }

    .bridge-stage {
      display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 14px;
      flex: 1; min-height: 0;
    }

    /* 左侧成员六边形列（52×58 正六边形，间距 10px） */
    .bridge-left {
      display: flex; flex-direction: column; align-items: center;
      padding: 4px 0; overflow-y: auto;
    }
    .rail-k {
      font-family: var(--font-hud);
      font-size: 9.5px; font-weight: 700; letter-spacing: .16em;
      color: var(--c-muted); margin-bottom: 10px; opacity: .72;
    }
    .members {
      display: flex; flex-direction: column; align-items: center; gap: 10px;
    }
    .hex-member {
      position: relative; margin: 0;
      display: flex; flex-direction: column; align-items: center;
      cursor: pointer; user-select: none;
      /* MARK:hex-transition-fix — hover 上改的是 .hex-badge 的 filter 辉光，
         过渡里少了 filter 就会一秒跳变。 */
      transition: transform .2s cubic-bezier(.25,.9,.35,1), opacity .2s ease-out;
    }
    .hex-member:hover { transform: translateY(-2px) scale(1.02); }
    .hex-member:hover .hex-badge {
      background: var(--c-glow-hi);
    }
    .hex-member:hover .hex-badge::before {
      box-shadow: 0 0 14px rgba(63,216,240,.52) inset;
    }
    .hex-member:active { transform: translateY(0); }
    .hex-member input.room-member {
      position: absolute; opacity: 0; width: 0; height: 0; pointer-events: none;
    }
    .hex-badge {
      position: relative; z-index: 1;
      /* MARK:btn-bigger — 成员六边形 52×58 → 60×68 */
      width: 60px; height: 68px;
      display: flex; align-items: center; justify-content: center;
      clip-path: var(--hex);
      background: var(--c-glow-dim);
      transition: opacity .18s ease-out, box-shadow .18s ease-out;
    }
    .hex-badge::before {
      content: ''; position: absolute; inset: 1.5px;
      clip-path: var(--hex);
      background: linear-gradient(180deg, #2F4378, #192548 60%, #101830);
      box-shadow: 0 1px 0 rgba(164,244,255,.35) inset, 0 0 10px rgba(63,216,240,.2) inset;
      transition: box-shadow .18s ease-out;
    }
    .hex-badge::after {
      content: ''; position: absolute; inset: 4px;
      clip-path: var(--hex);
      background: rgba(148,242,255,.18);
      pointer-events: none;
      mask: radial-gradient(circle, transparent 62%, #000 100%);
    }
    .hex-glyph {
      position: relative; z-index: 1;
      font-family: var(--font-hud);
      font-size: 19px; font-weight: 800; line-height: 1;
      color: var(--c-text);
      text-shadow: 0 0 10px rgba(63,216,240,.55);
    }
    .hex-name {
      margin-top: 6px; font-family: var(--font-hud); font-size: 11px; font-weight: 700;
      color: var(--c-muted); max-width: 72px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      letter-spacing: .04em; transition: color .18s ease-out;
    }
    /* 在线成员：呼吸外环（transform + opacity）+ 青蓝描边 3s 呼吸 */
    .hex-member.online::before {
      content: ''; position: absolute; top: -4px; left: 50%; z-index: 0;
      width: 68px; height: 76px; margin-left: -34px;
      clip-path: var(--hex);
      background: linear-gradient(180deg, rgba(164,248,255,.85) 0%, rgba(63,216,240,.42) 55%, rgba(63,216,240,.75) 100%);
      pointer-events: none;
      will-change: transform, opacity;
      animation: hex-ring-breath 3s ease-in-out infinite;
    }
    .hex-member.online:has(input.room-member:checked)::before {
      background: linear-gradient(180deg, rgba(255,214,154,.9) 0%, rgba(255,154,60,.45) 55%, rgba(255,176,88,.8) 100%);
    }
    .hex-member.online .hex-badge {
      background: var(--c-glow);
      will-change: opacity;
      animation: breath-a 3s ease-in-out infinite;
    }
    /* 离线成员：透明度 .35，无外环、无呼吸 */
    .hex-member.offline { opacity: .35; }
    .hex-member.offline .hex-badge { animation: none; }
    /* MARK:admin-status-ui — 成员停用/启用的手动开关。
       adminStatus 是存盘的人工态（active/offline/disabled/archived），与派生的 status 分开；
       界面只开放 active <-> offline 两态，disabled / archived 留给 API。
       按钮虽在 <label> 内，但它是 button（interactive content），不会触发 checkbox 切换。 */
    /* MARK:member-click-toggles — 停用态：变暗 + 删除线，够了。
       启用态用原有的 .hex-member.online 亮青呼吸 + checked 的橙金描边
       （checkbox 现在恒等于启用，所以橙金 = 已启用）。 */
    .hex-member.offline .hex-name { text-decoration: line-through; }
    .hex-member[role="button"]:focus-visible {
      outline: 2px solid var(--c-glow-hi); outline-offset: 3px; border-radius: 6px;
    }
    /* MARK:member-click-toggles — 停用态：变暗 + 删除线。 */
    .hex-member.offline .hex-name { text-decoration: line-through; }
    .hex-member[role="button"]:focus-visible {
      outline: 2px solid var(--c-glow-hi); outline-offset: 3px; border-radius: 6px;
    }
    /* 点了名（checked）：描边转橙金 --c-amber + 暖辉光 */
    .hex-member input.room-member:checked + .hex-badge {
      background: #FFD094;
    }
    .hex-member input.room-member:checked + .hex-badge::before {
      background: linear-gradient(180deg, #42395C, #21284A 62%, #131B36);
      box-shadow: 0 1px 0 rgba(255,224,176,.5) inset, 0 0 14px rgba(255,154,60,.42) inset;
    }
    .hex-member input.room-member:checked + .hex-badge .hex-glyph {
      color: #FFF6E8; text-shadow: 0 0 10px rgba(255,154,60,.75);
    }
    .hex-member input.room-member:checked ~ .hex-name { color: var(--c-text); }

    /* 中央主视口：消息流 + 底部左斜切输入栏 */
    .bridge-center {
      display: flex; flex-direction: column; gap: 10px;
      min-width: 0; min-height: 0;
    }
    .room-log {
      flex: 1; min-height: 220px; overflow-y: auto;
      display: flex; flex-direction: column; gap: 10px;
      padding: 2px 6px 4px 2px;
    }
    .msg {
      --agent-c: #3FD8F0;
      --agent-c-end: rgba(24,112,184,.35);
      position: relative;
      clip-path: var(--cut-md);
      background: linear-gradient(180deg, rgba(148,242,255,.52) 0%, rgba(63,216,240,.34) 55%, rgba(44,126,184,.4) 100%);
      padding: 14px 16px 14px 20px;
      transition: transform .18s cubic-bezier(.25,.9,.35,1), opacity .18s ease-out, box-shadow .18s ease-out;
    }
    .msg::before {
      content: ''; position: absolute; inset: 1.5px; z-index: 0; pointer-events: none;
      clip-path: var(--cut-md-in);
      background:
        linear-gradient(180deg, rgba(132,228,255,.12) 0%, transparent 22%),
        linear-gradient(180deg, rgba(44,64,114,.94) 0%, rgba(22,32,64,.96) 65%, rgba(16,24,48,.98) 100%);
      box-shadow:
        0 1px 0 rgba(180,246,255,.36) inset,
        0 0 0 1px rgba(148,242,255,.15) inset,
        0 0 18px rgba(63,216,240,.13) inset;
      transition: box-shadow .18s ease-out;
    }
    .msg::after {
      content: ''; position: absolute; left: 1.5px; top: 10px; bottom: 10px; width: 3.5px; z-index: 2;
      background: linear-gradient(180deg, rgba(255,255,255,.88) 0%, var(--agent-c) 22%, var(--agent-c-end) 82%, transparent 100%);
      box-shadow: 0 0 10px var(--agent-c);
    }
    .msg > * { position: relative; z-index: 1; }
    .msg:hover {
      background: linear-gradient(180deg, #B4F8FF 0%, var(--c-glow) 60%, rgba(255,154,60,.62) 100%);
      transform: translateY(-1px);
    }
    .msg:hover::before {
      box-shadow:
        0 1px 0 rgba(216,252,255,.56) inset,
        0 0 0 1px rgba(156,244,255,.3) inset,
        0 0 22px rgba(63,216,240,.24) inset;
    }
    .msg[data-agent="lead"]        { --agent-c: #3FD8F0; --agent-c-end: rgba(24,118,192,.32); }
    .msg[data-agent="antigravity"] { --agent-c: #FF9A3C; --agent-c-end: rgba(214,96,36,.32); }
    .msg[data-agent="codex"]       { --agent-c: #7FB2FF; --agent-c-end: rgba(74,108,214,.32); }
    .msg[data-agent="muse"]        { --agent-c: #C48CFF; --agent-c-end: rgba(132,74,214,.32); }
    .msg[data-agent="user"]        { --agent-c: #9AA8C4; --agent-c-end: rgba(94,112,148,.28); }
    .msg[data-agent="system"]      { --agent-c: #8296B8; --agent-c-end: rgba(74,92,126,.25); }
    /* MARK:room-host-ui — 非主持普通成员兜底色条，把亮青 lead 色条留给当前主持人 */
    .msg[data-agent="member"]      { --agent-c: #6CC6D9; --agent-c-end: rgba(64,132,168,.28); }
    .msg.pending { background: rgba(255,154,60,.52); }
    .msg.pending::before { background: linear-gradient(180deg, rgba(58,46,66,.92), rgba(26,26,48,.96)); }
    .msg.failed { background: rgba(255,85,102,.55); }
    .msg.failed::before { background: linear-gradient(180deg, rgba(72,30,46,.92), rgba(34,18,32,.96)); }
    /* MARK:needs-you-msg — stopped / loop_broken / audit.flags 等待人工介入消息的高亮边 */
    .msg.needs-you:not(.pending):not(.failed) { background: rgba(255,154,60,.48); }
    .msg.needs-you:not(.pending):not(.failed)::before { background: linear-gradient(180deg, rgba(64,44,58,.92), rgba(30,22,42,.96)); }
    .msg-hd { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
    .msg .who {
      font-family: var(--font-hud);
      font-weight: 800; font-size: 12px; letter-spacing: .09em; text-transform: uppercase;
      color: var(--agent-c);
      text-shadow: 0 0 8px rgba(63,216,240,.28);
    }
    .msg .when { font-family: var(--font-mono); color: var(--c-muted); font-size: 10.5px; font-variant-numeric: tabular-nums; opacity: .82; }
    .msg .txt {
      white-space: pre-wrap; word-break: break-word;
      margin-top: 6px; color: var(--c-text); font-size: 13.5px; line-height: 1.65;
    }
    /* MARK:md-lite — 成员回复里的 Markdown 现在真的渲染了，这里给样式；
       以前 ** 和反引号是裸露的，看着就是"冗余信息"。 */
    .msg .txt strong { color: #FFFFFF; font-weight: 700; text-shadow: 0 0 8px rgba(63,216,240,.25); }
    .msg .txt code {
      background: rgba(3,10,26,.55);
      border: 1px solid rgba(63,216,240,.20);
      padding: 1px 5px; border-radius: 3px;
      font-family: var(--font-mono); font-size: .9em;
      color: #9FE8FF; word-break: break-all;
    }
    .msg .txt .md-h {
      display: block; margin: 7px 0 3px;
      color: var(--c-glow); font-size: 13px; letter-spacing: .03em;
      text-shadow: 0 0 10px rgba(63,216,240,.3);
    }
    .msg-tier {
      margin-top: 4px; text-align: right;
      font-family: var(--font-mono);
      font-size: 9.5px; color: var(--c-muted); opacity: .55; letter-spacing: .04em;
    }

    .bridge-input-wrap { position: relative; }
    .room-input {
      width: 100%; height: 48px; min-height: 48px; max-height: 120px;
      padding: 12px 16px 12px 24px;
      clip-path: var(--slant-l);
      background: linear-gradient(180deg, rgba(16,22,42,.94), rgba(10,14,30,.98));
      border: 1.5px solid var(--c-glow-dim);
      resize: none;
    }

    .riskbox {
      border: 1px solid rgba(255,154,60,.52);
      clip-path: var(--cut-sm);
      background: rgba(34,30,48,.86);
      padding: 10px 14px; color: var(--c-text); font-size: 12.5px; margin: 10px 0;
    }
    .riskbox label { color: var(--c-text); display: flex; align-items: center; gap: 8px; margin: 0; font-size: 12.5px; }

    /* 滚动条 */
    .body::-webkit-scrollbar, .pre::-webkit-scrollbar, .room-log::-webkit-scrollbar, .bridge-left::-webkit-scrollbar { width: 6px; height: 6px; }
    .body::-webkit-scrollbar-thumb, .pre::-webkit-scrollbar-thumb, .room-log::-webkit-scrollbar-thumb, .bridge-left::-webkit-scrollbar-thumb {
      background: rgba(63,216,240,.35);
    }
    .body::-webkit-scrollbar-track, .pre::-webkit-scrollbar-track, .room-log::-webkit-scrollbar-track, .bridge-left::-webkit-scrollbar-track {
      background: rgba(10,14,30,.45);
    }

    /* MARK:radial-menu — 深色科技风悬浮六边形蜂巢轮盘 */
    /* MARK:radial-wheel-expand — 平时只显右侧 76px 核心六边形（收起不占布局空间）；悬停或 .open 沿 72° 均分五项错峰 30ms 展开，180ms ease-out translate+scale */
    .radial {
      /* MARK:radial-shift-grow — 核心球往左挪（right 76→108）给展开留空间；核心也放大到 60×68 */
      position: absolute; right: 108px; top: 50%;
      transform: translateY(-50%);
      width: 60px; height: 68px;
      z-index: 12;
      pointer-events: auto;
      display: flex; align-items: center; justify-content: center;
    }
    .radial-defs {
      position: absolute; width: 0; height: 0; overflow: hidden; pointer-events: none;
    }
    .radial-dial {
      position: absolute; left: 50%; top: 50%;
      /* MARK:btn-bigger — 圆盘随蜂巢半径放大 224 → 288 */
      width: 340px; height: 340px;
      margin: -170px 0 0 -170px;
      border-radius: 50%;
      pointer-events: none;
      z-index: 1;
    }
    .radial.open .radial-dial {
      pointer-events: auto;
    }
    .radial-item {
      position: absolute; left: 50%; top: 50%;
      /* MARK:btn-bigger — 蜂巢项 60×68 → 74×84，hero 66×74 → 84×94 */
      width: 82px; height: 92px;
      margin: -46px 0 0 -41px;
      padding: 0; border: 0; background: transparent;
      cursor: pointer;
      opacity: 0;
      pointer-events: none;
      transform: translate(0, 0) scale(.8);
      transform-origin: center;
      will-change: transform, opacity;
      transition: transform 260ms cubic-bezier(.22,.9,.28,1), opacity 240ms ease-out;
      transition-delay: 0ms;
      z-index: 2;
      outline: none;
    }
    .radial-item::before {
      content: ''; position: absolute; inset: -6px; border-radius: 50%; z-index: -1; pointer-events: none;
      background: radial-gradient(circle, rgba(63,216,240,.5) 0%, rgba(63,216,240,.14) 52%, transparent 74%);
      opacity: 0; transform: scale(.78);
      will-change: transform, opacity;
      transition: opacity 200ms ease-out, transform 220ms cubic-bezier(.22,.9,.28,1);
    }
    .radial-item.danger::before {
      background: radial-gradient(circle, rgba(255,85,102,.52) 0%, rgba(255,85,102,.16) 52%, transparent 74%);
    }
    .radial-item.hero {
      width: 94px; height: 106px;
      margin: -53px 0 0 -47px;
    }
    .radial.open .radial-item {
      opacity: 1;
      pointer-events: auto;
      transform: translate(var(--tx), var(--ty)) scale(1);
      transition-delay: calc(var(--i, 0) * 30ms);
    }
    .radial.open .radial-item:hover,
    .radial.open .radial-item:focus-visible {
      transform: translate(var(--tx), var(--ty)) scale(1.06);
      transition-delay: 0ms;
      z-index: 4;
    }
    .radial.open .radial-item:hover::before,
    .radial.open .radial-item:focus-visible::before {
      opacity: 1;
      transform: scale(1.08);
    }
    .radial.open .radial-item:active {
      transform: translate(var(--tx), var(--ty)) scale(.97);
      transition-duration: 40ms;
      transition-delay: 0ms;
    }
    .hex-svg {
      display: block; width: 100%; height: 100%; overflow: visible;
    }
    .hex-outer {
      fill: url(#hk-hex-bg);
      stroke: rgba(63,216,240,.58);
      stroke-width: 1.2;
      transition: fill 180ms ease-out, stroke 180ms ease-out, stroke-width 180ms ease-out;
    }
    .radial-item:hover .hex-outer,
    .radial-item:focus-visible .hex-outer {
      fill: url(#hk-hex-hover);
      stroke: var(--c-glow-hi);
      stroke-width: 1.45;
    }
    .radial-item.hero .hex-outer {
      fill: url(#hk-hex-hero);
      stroke: var(--c-glow);
      stroke-width: 1.45;
    }
    .radial-item.hero:hover .hex-outer,
    .radial-item.hero:focus-visible .hex-outer {
      stroke: #CCF8FF;
      stroke-width: 1.6;
    }
    .radial-item.danger .hex-outer {
      fill: url(#hk-hex-danger);
      stroke: rgba(255,96,114,.72);
    }
    .radial-item.danger:hover .hex-outer,
    .radial-item.danger:focus-visible .hex-outer {
      stroke: #FFB8C2;
      stroke-width: 1.45;
    }
    .hex-rim {
      fill: none;
      stroke: rgba(160,242,255,.32);
      stroke-width: .9;
      pointer-events: none;
      transition: stroke 180ms ease-out;
    }
    .radial-item:hover .hex-rim,
    .radial-item:focus-visible .hex-rim {
      stroke: rgba(204,248,255,.78);
    }
    .radial-item.danger .hex-rim { stroke: rgba(255,156,168,.35); }
    .radial-item.danger:hover .hex-rim { stroke: rgba(255,204,210,.8); }
    .hex-diamond {
      fill: rgba(148,242,255,.26);
      stroke: rgba(148,242,255,.78);
      stroke-width: .85;
      pointer-events: none;
      transition: fill 180ms ease-out, stroke 180ms ease-out;
    }
    .radial-item:hover .hex-diamond {
      fill: rgba(204,248,255,.68);
      stroke: #FFFFFF;
    }
    .radial-item.danger .hex-diamond {
      fill: rgba(255,120,136,.32);
      stroke: rgba(255,176,186,.82);
    }
    .hex-line {
      stroke: rgba(148,242,255,.32);
      stroke-width: .7;
      pointer-events: none;
    }
    .radial-item.danger .hex-line { stroke: rgba(255,156,168,.34); }
    .radial-labels { pointer-events: none; }
    .radial-labels .sym {
      fill: var(--c-glow-hi);
      font: 700 18.5px/1 'Segoe UI Symbol', 'Cambria Math', var(--font-hud);
      text-anchor: middle; dominant-baseline: central;
    }
    .radial-labels .lbl {
      fill: #F2F8FF;
      font: 800 13.5px/1 var(--font-hud);
      text-anchor: middle; dominant-baseline: central;
      letter-spacing: .1em;
      paint-order: stroke; stroke: #070C1A; stroke-width: 2.6px;
    }
    .radial-labels .lbl.hero-lbl {
      font-size: 15px; fill: #FFFFFF; letter-spacing: .12em;
    }
    .radial-labels .sym.danger-sym { fill: #FFA6B0; }
    .hero-tag {
      fill: var(--c-amber);
      stroke: #FFF3DE; stroke-width: 1px;
    }
    .hero-tag-txt {
      fill: #FFFBF4;
      font: 800 9.5px/1 var(--font-hud);
      letter-spacing: .12em;
      text-anchor: middle; dominant-baseline: central;
      paint-order: stroke; stroke: #3E1900; stroke-width: 1.6px;
    }
    .radial-core {
      position: relative; z-index: 3;
      width: 52px; height: 60px;
      padding: 0; border: 0; background: transparent;
      cursor: pointer; outline: none;
      will-change: transform, opacity;
      transition: transform 240ms cubic-bezier(.22,.9,.28,1), opacity 220ms ease-out;
    }
    .radial-core::before {
      content: ''; position: absolute; inset: -10px; border-radius: 50%; z-index: -1; pointer-events: none;
      background: radial-gradient(circle, rgba(63,216,240,.58) 0%, rgba(63,216,240,.18) 50%, transparent 74%);
      will-change: transform, opacity;
      animation: breath-core 4s ease-in-out infinite;
      transition: opacity 220ms ease-out, transform 240ms cubic-bezier(.22,.9,.28,1);
    }
    .radial-core .hex-outer {
      fill: url(#hk-hex-core);
      stroke: var(--c-glow);
      stroke-width: 1.4;
    }
    .radial-core:hover,
    .radial.open .radial-core {
      transform: scale(1.06);
    }
    .radial-core:hover::before,
    .radial.open .radial-core::before {
      animation: none;
      opacity: 1;
      transform: scale(1.18);
    }
    .radial-core:hover .hex-outer,
    .radial.open .radial-core .hex-outer {
      stroke: #CCF8FF;
      stroke-width: 1.6;
    }
    .radial-core:hover .hex-rim,
    .radial.open .radial-core .hex-rim {
      stroke: rgba(204,248,255,.85);
    }
    .radial-core-glyph {
      fill: #FFFFFF;
      font: 700 21px/1 'Segoe UI Symbol', var(--font-hud);
      text-anchor: middle; dominant-baseline: central;
      transform-box: fill-box; transform-origin: center;
      transition: transform 220ms cubic-bezier(.22,.9,.28,1);
    }
    .radial.open .radial-core-glyph { transform: rotate(30deg); }
    .radial-core-lbl {
      fill: var(--c-glow-hi);
      font: 800 10.5px/1 var(--font-hud);
      letter-spacing: .12em;
      text-anchor: middle; dominant-baseline: central;
      paint-order: stroke; stroke: #070C1A; stroke-width: 2px;
    }

    @media (max-width: 760px) {
      .body { padding: 12px; }
      .grid { grid-template-columns: repeat(2,1fr); }
      .board { grid-template-columns: repeat(2,1fr); }
      .bridge-stage { grid-template-columns: 62px minmax(0, 1fr); gap: 10px; }
    }
    @media (max-width: 520px) {
      .radial {
        top: auto; bottom: 100px; right: 76px; transform: none;
      }
    }
    /* MARK:no-reduced-motion — 这里原本有 @media (prefers-reduced-motion: reduce)
       把 animation 全停、transition 压到 0.01ms。但本机 Windows 的
       MinAnimate=0 / VisualFXSetting=2（最佳性能）会让 Chromium 把
       prefers-reduced-motion 判成 reduce，于是整块面板一动都不动、
       所有交互瞬间完成——用户看到的就是「没动效 + 过渡没了 + 生硬」。
       这套动效是面板自身的产品需求，不该被系统全局设置一刀切掉，故移除。
       若以后要照顾动效敏感用户，应做成面板内的开关而不是跟系统走。 */
  `;

  root.innerHTML = '<style>' + css + '</style>' +
    '<button class="fab" id="fab">⬡ 协同</button>' +
    '<section class="panel" id="panel">' +
      '<div class="head">' +
        '<div class="brand"><span class="brand-gem">❖</span><div class="brand-stack"><div class="title">作战会议室</div><div class="brand-bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div></div></div>' +
        /* MARK:needs-you-badge — 面板顶部「需要你」角标，仅在 needsYouCount > 0 时显示，点击筛选并定位 */
        '<button type="button" class="iconbtn needs-you-btn" id="needs-you-badge" style="display:none" title="只看需要你介入的消息"></button>' +
        '<button class="iconbtn" id="refresh">↻ 刷新</button><button class="iconbtn" id="close">✕ 收起</button>' +
      '</div>' +
      '<div class="tabs" id="tabs"></div><div class="body" id="body"></div>' +
      /* MARK:radial-menu — 深色科技风五项均分蜂巢轮盘 */
      /* MARK:radial-direct-action — 删除重复的新建/交接，仅保留召集/总结/自动/停止/刷新，全部通过 data-action 直接调闭包函数 */
      '<div class="radial" id="radial">' +
        '<svg class="radial-defs" width="0" height="0" aria-hidden="true">' +
          '<defs>' +
            '<linearGradient id="hk-hex-bg" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="#2A3C6E" stop-opacity="0.94"/>' +
              '<stop offset="60%" stop-color="#162140" stop-opacity="0.96"/>' +
              '<stop offset="100%" stop-color="#0E1529" stop-opacity="0.98"/>' +
            '</linearGradient>' +
            '<linearGradient id="hk-hex-hover" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="#3C5FA0" stop-opacity="0.97"/>' +
              '<stop offset="100%" stop-color="#1B305E" stop-opacity="0.99"/>' +
            '</linearGradient>' +
            '<linearGradient id="hk-hex-hero" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="#3DC4EA" stop-opacity="0.96"/>' +
              '<stop offset="55%" stop-color="#1E6FA3" stop-opacity="0.97"/>' +
              '<stop offset="100%" stop-color="#123A62" stop-opacity="0.99"/>' +
            '</linearGradient>' +
            '<linearGradient id="hk-hex-core" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="#38BDE4" stop-opacity="0.96"/>' +
              '<stop offset="58%" stop-color="#1B6696" stop-opacity="0.97"/>' +
              '<stop offset="100%" stop-color="#103658" stop-opacity="0.99"/>' +
            '</linearGradient>' +
            '<linearGradient id="hk-hex-danger" x1="0" y1="0" x2="0" y2="1">' +
              '<stop offset="0%" stop-color="#8A2E44" stop-opacity="0.95"/>' +
              '<stop offset="100%" stop-color="#3A1626" stop-opacity="0.98"/>' +
            '</linearGradient>' +
          '</defs>' +
        '</svg>' +
        '<div class="radial-dial" id="radial-dial" role="menu" aria-label="舰桥快捷指令">' +
          /* 5 项按 72° 均分（-26° / -98° / -170° / +118° / +46°，R=66px），每项错峰 30ms */
          '<button type="button" class="radial-item radial-sector hero" data-action="send" title="召集" style="--i:0;--tx:86px;--ty:-42px">' +
            '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
              '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
              '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
              '<line class="hex-line" x1="21" y1="47" x2="34" y2="47"/><line class="hex-line" x1="46" y1="47" x2="59" y2="47"/>' +
              '<polygon class="hex-diamond" points="40,43 44,47 40,51 36,47"/>' +
              '<g class="radial-labels"><text class="sym" x="40" y="31">⟁</text><text class="lbl hero-lbl" x="40" y="64">召集</text></g>' +
              '<polygon class="hero-tag" points="45,9 76,9 71,22 40,22"/><text class="hero-tag-txt" x="58" y="15.5">出击</text>' +
            '</svg>' +
          '</button>' +
          '<button type="button" class="radial-item radial-sector" data-action="summary" title="总结" style="--i:1;--tx:-14px;--ty:-95px">' +
            '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
              '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
              '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
              '<line class="hex-line" x1="21" y1="47" x2="34" y2="47"/><line class="hex-line" x1="46" y1="47" x2="59" y2="47"/>' +
              '<polygon class="hex-diamond" points="40,43 44,47 40,51 36,47"/>' +
              '<g class="radial-labels"><text class="sym" x="40" y="31">❖</text><text class="lbl" x="40" y="64">总结</text></g>' +
            '</svg>' +
          '</button>' +
          '<button type="button" class="radial-item radial-sector" data-action="auto" title="自动" style="--i:2;--tx:-95px;--ty:-16px">' +
            '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
              '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
              '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
              '<line class="hex-line" x1="21" y1="47" x2="34" y2="47"/><line class="hex-line" x1="46" y1="47" x2="59" y2="47"/>' +
              '<polygon class="hex-diamond" points="40,43 44,47 40,51 36,47"/>' +
              '<g class="radial-labels"><text class="sym" x="40" y="31">⬡</text><text class="lbl" x="40" y="64">自动</text></g>' +
            '</svg>' +
          '</button>' +
          '<button type="button" class="radial-item radial-sector" data-action="refresh" title="刷新" style="--i:3;--tx:-45px;--ty:85px">' +
            '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
              '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
              '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
              '<line class="hex-line" x1="21" y1="47" x2="34" y2="47"/><line class="hex-line" x1="46" y1="47" x2="59" y2="47"/>' +
              '<polygon class="hex-diamond" points="40,43 44,47 40,51 36,47"/>' +
              '<g class="radial-labels"><text class="sym" x="40" y="31">↻</text><text class="lbl" x="40" y="64">刷新</text></g>' +
            '</svg>' +
          '</button>' +
          '<button type="button" class="radial-item radial-sector danger" data-action="stop" title="停止" style="--i:4;--tx:67px;--ty:69px">' +
            '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
              '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
              '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
              '<line class="hex-line" x1="21" y1="47" x2="34" y2="47"/><line class="hex-line" x1="46" y1="47" x2="59" y2="47"/>' +
              '<polygon class="hex-diamond" points="40,43 44,47 40,51 36,47"/>' +
              '<g class="radial-labels"><text class="sym danger-sym" x="40" y="31">⏹&#xFE0E;</text><text class="lbl" x="40" y="64">停止</text></g>' +
            '</svg>' +
          '</button>' +
        '</div>' +
        '<button type="button" class="radial-core" id="radial-core" title="舰桥快捷指令">' +
          '<svg class="hex-svg" viewBox="0 0 80 92" aria-hidden="true">' +
            '<polygon class="hex-outer" points="40,4 76.4,25 76.4,67 40,88 3.6,67 3.6,25"/>' +
            '<polygon class="hex-rim" points="40,10 71.2,28 71.2,64 40,82 8.8,64 8.8,28"/>' +
            '<polygon class="hex-diamond" points="40,46 44,50 40,54 36,50"/>' +
            '<text class="radial-core-glyph" x="40" y="32">⬡</text>' +
            '<text class="radial-core-lbl" x="40" y="67">指令</text>' +
          '</svg>' +
        '</button>' +
      '</div>' +
      '<div class="modal" id="modal"><div class="box" id="modalbox"></div></div>' +
    '</section>';

  const $ = (id) => root.getElementById(id);
  let state = null;
  // MARK:default-tab-room — 打开面板默认落在会议室：这是唯一每天都要用的页，
  // 原来默认 'overview'，每次打开都要多点一下。
  let tab = 'room';
  // MARK:project-persist — 启动时从 localStorage 恢复上次选中的工程；roomHtml 会在工程已归档/不存在时自动回落到「全部项目」。
  const savedProjectId = (() => { try { return localStorage.getItem('dsh_multiagent_projectId') || ''; } catch { return ''; } })();
  const uiState = { projectId: savedProjectId, phaseId: '', round: '1', totalRounds: '2', memberIds: null, selectedMemberIds: null, memberSelectionTouched: false, input: '', bridgeEnabled: false, newestFirst: true, onlyNeedsYou: false };
  let notice = '';
  let noticeErr = false;
  let timer = null;
  let refreshing = false;
  let pendingRefresh = false;
  let pendingFull = false;
  let expectedActiveUntil = 0;

  // MARK:poll-smart-lifecycle — 方案 B（任务驱动按需启停 + 空闲归零 + 隐藏暂停 + 切回补刷）：
  // 仅当面板展开、页面可见且存在活跃任务（workingCount > 0 / roomLock 非 idle / orch 运行中）时开启 15s 轮询；
  // 空闲或 document.hidden 时彻底停表、不发请求；展开面板 / 发起任务 / 页面重新可见时刷新并按需拉起。
  const POLL_INTERVAL_MS = 15000;
  const isPanelOpen = () => Boolean($('panel')?.classList.contains('open'));
  const getWorkingCount = () => {
    const att = state?.room?.attention ?? state?.rooms?.[0]?.attention;
    if (att && att.workingCount != null) return Number(att.workingCount) || 0;
    const msgs = state?.rooms?.[0]?.messages || [];
    return msgs.filter(m => m && m.kind === 'agent' && m.status === 'running').length;
  };
  const hasActiveWork = () => {
    if (expectedActiveUntil > Date.now()) return true;
    if (getWorkingCount() > 0) return true;
    const orchStatus = state?.rooms?.[0]?.orch?.status;
    if (orchStatus === 'running' || orchStatus === 'stopping') return true;
    const lockMode = state?.room?.lockMode;
    if (lockMode && lockMode !== 'idle') return true;
    if ((Number(state?.counts?.running) || 0) > 0) return true;
    return false;
  };
  const stopPolling = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };
  const startPolling = () => {
    if (timer || !isPanelOpen() || document.hidden) return;
    timer = setInterval(() => {
      if (!isPanelOpen() || document.hidden || !hasActiveWork()) { stopPolling(); return; }
      refresh(true);
    }, POLL_INTERVAL_MS);
  };
  const syncPolling = () => {
    if (isPanelOpen() && !document.hidden && hasActiveWork()) startPolling();
    else stopPolling();
  };


  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const api = async (path, opts) => {
    const res = await fetch('/dsh-multiagent' + path, Object.assign({ headers: { 'content-type': 'application/json' } }, opts || {}));
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
  };
  // MARK:notice-norender — 提示只更新提示条本身，不重建 DOM。
  // 原先这里直接 render()，于是一次 setNotice 就把输入框内容、光标焦点、
  // 下拉框展开状态、滚动位置全部冲掉——这就是「重绘刷新」那个毛病的根。
  const paintNotice = () => {
    const el = root.querySelector('.notice');
    if (!el) { render(); return; }
    el.textContent = notice || '';
    el.style.display = notice ? '' : 'none';
    el.className = 'notice' + (noticeErr ? ' err' : '');
  };
  const setNotice = (text, err) => { notice = text || ''; noticeErr = !!err; paintNotice(); };
  const projects = () => (state && state.projects ? state.projects.filter(p => p.status !== 'archived') : []);
  const agents = () => (state && state.agents ? state.agents : []);
  const tasks = () => (state && state.tasks ? state.tasks : []);
  const phases = () => (state && state.phases ? state.phases : []);
  const proposals = () => (state && state.proposals ? state.proposals : []);
  const runs = () => (state && state.runs ? state.runs : []);
  const projectOf = (id) => projects().find(p => p.id === id);
  const agentOf = (id) => agents().find(a => a.id === id);
  // MARK:default-auto-members — 默认只召集 room.autoMemberIds（快的那批）；
  // 只有用户本轮显式点过成员卡（memberSelectionTouched）才按用户选择发送；
  // 无论哪种，一律过滤掉 adminStatus !== 'active' 的成员。
  const isAgentAdminActive = (a) => Boolean(a && (a.adminStatus || 'active') === 'active');
  function resolveRoomTargetAgentIds(room) {
    const r = room || (state && state.rooms && state.rooms[0]) || {};
    const raw = (uiState.memberSelectionTouched && Array.isArray(uiState.selectedMemberIds))
      ? uiState.selectedMemberIds
      : (Array.isArray(r.autoMemberIds) && r.autoMemberIds.length ? r.autoMemberIds : ['agt_lead', 'agt_codex']);
    const seen = new Set();
    const out = [];
    for (const id of raw) {
      if (!id || seen.has(id)) continue;
      const a = agentOf(id);
      if (!isAgentAdminActive(a)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  function syncMemberCardsDom(room) {
    const selectedSet = new Set(resolveRoomTargetAgentIds(room));
    root.querySelectorAll('[data-member-card]').forEach((el) => {
      const id = el.getAttribute('data-member-card');
      const a = agentOf(id);
      const offline = !isAgentAdminActive(a);
      const selected = !offline && selectedSet.has(id);
      const cb = el.querySelector('input.room-member');
      if (cb) cb.checked = selected;
      const name = String(a?.name || id || '');
      el.title = offline
        ? name + '（已停用，点一下恢复并加入本轮）'
        : (selected
          ? name + '（本轮已点名，点击取消；右键/Shift+点 停用）'
          : name + '（在线未点名，点击加入本轮；右键/Shift+点 停用）');
    });
  }

  function captureRoomUi() {
    if (tab !== 'room') return;
    const p = $('room-project'); if (p) uiState.projectId = p.value;
        const members = root.querySelectorAll('.room-member');
    // MARK:member-click-toggles — uiState.memberIds 已无用（成员勾选态现在由 adminStatus 派生），不再写入。
        const input = $('room-input'); if (input) uiState.input = input.value;
  }

  function isEditingPanel() {
    const el = root.activeElement;
    if (!el) return false;
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
  }

  async function refresh(soft) {
    // MARK:refresh-queue-and-live — ① 请求并发时原来直接 return 丢掉后续手动刷新，
    // 改为登记 pendingRefresh 并在 finally 里补一次；② 焦点留在 #room-input（如刚点过轮盘
    // mousedown.preventDefault）时，renderRoomLive 只更新消息区和角标不碰输入框，
    // 应该立刻局部刷新而不是把实时消息一直憋到失焦。
    if (refreshing) {
      pendingRefresh = true;
      if (!soft) pendingFull = true;
      return;
    }
    refreshing = true;
    try {
      captureRoomUi();
      const r = await api('/api/state');
      state = r.state;
      expectedActiveUntil = 0;
      const editing = isEditingPanel();
      if (tab === 'room' && (soft || editing) && root.querySelector('.room-log')) {
        renderRoomLive();
        if (editing && !soft) { pendingRefresh = true; pendingFull = true; }
        return;
      }
      if (editing) { pendingRefresh = true; if (!soft) pendingFull = true; return; }
      render();
    } catch (e) { setNotice('读取失败：' + e.message, true); }
    finally {
      refreshing = false;
      syncPolling();
      flushPendingRefresh();
    }
  }

  // MARK:flush-pending-refresh — finally 与 focusout 共用：按 pendingFull 决定全量/局部，并复位两个标记。
  // 原来 focusout 写死 refresh(true) 且不清 pendingFull：输入时被推迟的全量重绘（顶栏工程/成员变更）
  // 失焦后被降级成只刷 .room-log 的局部刷新。
  function flushPendingRefresh() {
    if (!pendingRefresh || isEditingPanel()) return;
    const nextFull = pendingFull;
    pendingRefresh = false;
    pendingFull = false;
    refresh(!nextFull);
  }

  function tabsHtml() {
    // MARK:tabs-slim — 日常只用会议室/提案/任务板/总览；其余五个收进"更多"，
    // 原来九个标签把顶栏排满、字号被压得很小。
    const main = [['room','会议室'],['proposals','提案'],['board','任务板'],['overview','总览']];
    const more = [['phases','阶段'],['handoffs','交接'],['projects','项目'],['agents','Agents'],['runs','运行']];
    const mk = ([id, label]) => '<button class="tab ' + (tab === id ? 'active' : '') + '" data-tab="' + id + '">' + label + '</button>';
    const moreActive = more.some(([id]) => id === tab);
    return main.map(mk).join('')
      + '<button class="tab tab-more' + (moreActive ? ' active' : '') + '" id="tab-more">更多' + (moreActive ? ' ▾' : ' ▸') + '</button>'
      + '<span id="tab-extra" style="display:' + (moreActive ? 'contents' : 'none') + '">' + more.map(mk).join('') + '</span>';
  }

  function overviewHtml() {
    const s = state || { counts: {}, projects: [], agents: [], tasks: [], runs: [] };
    const running = tasks().filter(t => t.status === 'running').length;
    const blocked = tasks().filter(t => t.status === 'blocked').length;
    return '<div class="grid">' +
      '<div class="card"><div class="k">项目</div><div class="v">' + (s.counts.projects || 0) + '</div></div>' +
      '<div class="card"><div class="k">成员</div><div class="v">' + (s.counts.agents || 0) + '</div></div>' +
      '<div class="card"><div class="k">进行中</div><div class="v">' + running + '</div></div>' +
      '<div class="card"><div class="k">阻塞</div><div class="v">' + blocked + '</div></div></div>' +
      '<div class="section">项目</div><div class="list">' + projects().map(p =>
        '<div class="item"><span class="stat-corner">' + tasks().filter(t => t.projectId === p.id).length + ' 任务</span><strong>' + esc(p.name) + '</strong>' +
        (p.description ? '<details class="fold"><summary>简介</summary><div class="fold-body">' + esc(p.description) + '</div></details>' : '') + '</div>').join('') + '</div>' +
      '<div class="section">最近活动</div><div class="list">' + (runs().length ? runs().slice(0, 6).map(r =>
        '<div class="item"><span class="stat-corner">' + esc(String(r.updatedAt || '').slice(11, 16)) + '</span><span class="pill">' + esc(r.status) + '</span><strong>' + esc(agentOf(r.agentId)?.name || '成员') + '</strong>' +
        (projectOf(r.projectId)?.name ? ' <span class="muted">· ' + esc(projectOf(r.projectId).name) + '</span>' : '') + '</div>').join('') : '<div class="empty">暂无运行记录</div>') + '</div>';
  }

  function boardHtml() {
    const lanes = [['backlog','Backlog'],['ready','Ready'],['running','Running'],['review','Review'],['done','Done'],['blocked','Blocked']];
    return '<div class="row" style="margin-bottom:10px"><div class="col"></div><button class="btn primary" id="newtask">＋ 新任务</button></div>' +
      '<div class="board">' + lanes.map(([st,label]) => '<div class="lane"><h4>' + label + ' · ' + tasks().filter(t => t.status === st).length + '</h4>' +
        tasks().filter(t => t.status === st).map(t => '<div class="task" data-task="' + esc(t.id) + '"><div class="tt">' + esc(t.title) + '</div><div class="meta"><span class="pill ' + esc(t.priority) + '">' + esc(t.priority) + '</span>' +
        esc(agentOf(t.agentId)?.name || '未派发') + (projectOf(t.projectId)?.name ? ' · ' + esc(projectOf(t.projectId).name) : '') + '</div></div>').join('') + '</div>').join('') + '</div>';
  }

  // MARK:archive-project — 工程原来只能建不能收，攒多了会堆垃圾；在每个工程项加「归档」按钮，走后端 status='archived' 隐藏
  function projectsHtml() {
    return '<div class="row" style="margin-bottom:10px"><div class="col"></div><button class="btn primary" id="newproject">＋ 新项目</button></div>' +
      '<div class="list">' + projects().map(p => '<div class="item"><div class="row"><div class="col"><strong>' + esc(p.name) + '</strong></div><span class="muted num" style="font-size:10.5px;opacity:.72">任务 ' + tasks().filter(t => t.projectId === p.id).length + ' · 成员 ' + agents().filter(a => (a.projectIds || []).includes(p.id)).length + '</span><button type="button" class="iconbtn" style="height:26px;padding:0 12px;font-size:11px" data-archive-project="' + esc(p.id) + '" title="归档此工程">归档</button></div>' +
      (p.description ? '<details class="fold"><summary>简介</summary><div class="fold-body">' + esc(p.description) + '</div></details>' : '') + '</div>').join('') + '</div>';
  }

  function agentsHtml() {
    return '<div class="row" style="margin-bottom:10px"><div class="col"></div><button class="btn primary" id="newagent">＋ 新成员</button></div>' +
      '<div class="list">' + agents().map(a => {
        const projNames = (a.projectIds || []).map(id => projectOf(id)?.name).filter(Boolean).map(esc).join('、');
        return '<div class="item"><strong>' + esc(a.name) + '</strong> <span class="pill">' + esc(a.role) + '</span>' +
          (projNames ? '<div class="muted">' + projNames + '</div>' : '') +
          (a.description ? '<details class="fold"><summary>职责</summary><div class="fold-body">' + esc(a.description) + '</div></details>' : '') +
          '<span class="tier-badge">' + esc(a.model || 'inherit') + '</span></div>';
      }).join('') + '</div>';
  }

  // MARK:msg-strip-injection — 成员回复里会把内部的「工程先行协议 / 六项声明 / 红线」
  // 原样带出来，那些是给 agent 自查用的，用户不需要看。这里按整行过滤，剩下的才是
  // 真正的回答。只去掉声明行本身，不动正文。
  const INJECT_LINE = /^(?:六项声明|工程先行|影响对象[：:]|影响方式[：:]|最坏结果[：:]|回滚路径[：:]|镜像模拟[：:]|独立工程日志[：:]|独立日志[：:]|本项目日志[：:]|红线[：:]|RISK_PROTOCOL|内部自查|不要输出|你是 DSH lead|本场会议)/;
  // 把行首的 Markdown 标记、编号（1. / 1、/ 1)）、项目符号和包裹括号全部剥掉，
  // 否则「1. 影响对象：…」和「【工程先行协议…】」会从行首匹配里漏过去。
  function coreOf(line) {
    return String(line)
      .replace(/^[\s\u3000]+/, '')
      .replace(/^(?:[#>*\-+·•]|\d+[.、)）]|[【\[（(])+/g, '')
      .replace(/[*【】\[\]（）()]/g, '')
      .trim();
  }
  function stripInjection(text) {
    // MARK:strip-model-tag — 后端在每条回复前塞了一行 `【deepseek-flash】` 之类的模型标记
    // （index.js 的 MARK:model-tag）。卡片右下角本来就显示模型档位，这行纯属重复，
    // 而且它挡在正文最前面，最容易被当成"注入词没拦住"。
    const body = String(text || '').replace(/^\s*【[^】\n]{1,60}】\s*\n?/, '');
    const lines = body.split(/\r?\n/);
    const kept = [];
    let dropped = 0;
    for (const ln of lines) {
      const t = ln.trim();
      if (!t) { kept.push(''); continue; }
      if (INJECT_LINE.test(coreOf(t))) { dropped++; continue; }
      kept.push(ln);
    }
    const out = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: out, dropped };
  }

  // MARK:md-lite — 成员回复是 Markdown，但之前直接 esc 成纯文本，
  // 于是 `**交付了什么**` 和 `` `node --version` `` 的标记原样漏在界面上——
  // 用户说的"冗余信息"就是这个。这里做最小渲染：先转义再替换，只认粗体、
  // 行内代码、标题和列表前缀，别的一概不动。
  function mdLite(text) {
    let out = esc(String(text || ''));
    // MARK:md-code-protect — 先用占位符保护行内代码，避免代码里的 `**` 被误替换成 <strong>。
    const codes = [];
    out = out.replace(/`([^`\n]{1,200})`/g, (_, c) => {
      const idx = codes.push('<code>' + c + '</code>') - 1;
      return '\x00CODE' + idx + '\x00';
    });
    // 粗体：**...**
    out = out.replace(/\*\*([^*\n]{1,120})\*\*/g, '<strong>$1</strong>');
    // 行首标题：## xxx
    out = out.replace(/^#{1,4}\s+(.+)$/gm, '<b class="md-h">$1</b>');
    out = out.replace(/\x00CODE(\d+)\x00/g, (_, i) => codes[Number(i)] || '');
    return out;
  }

  function runsHtml() {
    return '<div class="list">' + (runs().length ? runs().map(r => '<div class="item"><span class="stat-corner">' + esc(String(r.updatedAt || '').slice(11, 16)) + '</span><span class="pill">' + esc(r.status) + '</span><strong>' + esc(agentOf(r.agentId)?.name || '成员') + '</strong>' +
      (projectOf(r.projectId)?.name ? ' <span class="muted">· ' + esc(projectOf(r.projectId).name) + '</span>' : '') +
      (r.result ? '<div class="muted" style="margin-top:4px">' + esc(String(r.result).slice(0, 180)) + '</div>' : '') + '</div>').join('') : '<div class="empty">暂无运行</div>') + '</div>';
  }

  // MARK:project-filter — 按当前选中的工程隔离会议室消息：
  // 选「全部项目」(uiState.projectId === '') 时返回全量；选具体工程 P 时仅保留 m.projectId === P（未标 projectId 的早期消息只在全部视图可见）。
  const filterMsgsByProject = (msgs) => {
    const list = Array.isArray(msgs) ? msgs : [];
    const pid = uiState.projectId || '';
    if (!pid) return list;
    return list.filter(m => m && m.projectId === pid);
  };

  // MARK:needs-you-filter — 与后端 store.roomAttention 保持完全一致的 5 条判定规则
  const isNeedsYouMsg = (m) => Boolean(
    m && m.kind === 'agent' && (
      m.status === 'failed' ||
      m.status === 'stopped' ||
      m.status === 'loop_broken' ||
      m.status === 'pending' ||
      (Array.isArray(m.audit?.flags) && m.audit.flags.length > 0)
    )
  );
  // MARK:project-filter — 「需要你」计数与当前工程视图保持一致：全部项目时优先复用后端 attention 计数，
  // 选中具体工程时在前端按同一套 isNeedsYouMsg 规则基于工程过滤后的消息重算，避免角标与列表脱节。
  const getNeedsYouCount = () => {
    const msgs = state?.rooms?.[0]?.messages || state?.room?.messages || [];
    if (uiState.projectId) {
      return filterMsgsByProject(msgs).filter(isNeedsYouMsg).length;
    }
    const backendCount = state?.room?.attention?.needsYouCount ?? state?.rooms?.[0]?.attention?.needsYouCount;
    if (backendCount != null) return Number(backendCount) || 0;
    return msgs.filter(isNeedsYouMsg).length;
  };
  function updateNeedsYouBadge() {
    const btn = $('needs-you-badge');
    if (!btn) return;
    const count = getNeedsYouCount();
    if (count > 0) {
      btn.style.display = '';
      btn.classList.toggle('active', !!uiState.onlyNeedsYou);
      btn.innerHTML = '需要你 <span class="num">' + count + '</span>' + (uiState.onlyNeedsYou ? ' · 筛选中' : '');
    } else {
      btn.style.display = 'none';
      btn.classList.remove('active');
      if (uiState.onlyNeedsYou) uiState.onlyNeedsYou = false;
    }
  }

  function roomMessagesHtml(room) {
    // MARK:newest-first — 默认把最新消息放在最上面（置顶），打开面板第一眼就是刚发生的事。
    // 状态行/系统提示仍留在原顺序里，只是整体倒排；关掉开关就回到传统「旧上新下」。
    // MARK:project-filter — 先按当前工程过滤再截最近 60 条，避免具体工程消息被全量尾部挤出窗口；空态给明确提示。
    const scoped = filterMsgsByProject(room.messages || []);
    if (uiState.projectId && !scoped.length) {
      return '<div class="empty">这个工程还没有讨论记录</div>';
    }
    const raw = scoped.slice(-60);
    const ordered = uiState.newestFirst === false ? raw : raw.slice().reverse();
    const list = uiState.onlyNeedsYou ? ordered.filter(isNeedsYouMsg) : ordered;
    if (uiState.onlyNeedsYou && !list.length) {
      return '<div class="empty">当前显示窗口内无待处理消息（再点顶部「需要你」恢复全部）</div>';
    }
    const currentHostId = room?.hostAgentId || (room?.memberAgentIds || [])[0] || 'agt_codex';
    return list.map(m => {
      const a = agentOf(m.agentId);
      const who = m.kind === 'user' ? '你' : m.kind === 'system' ? '系统' : (a?.name || '成员');
      const aid = String(m.agentId || a?.name || '').toLowerCase();
      // MARK:room-host-ui — 消息卡片 lead 色条按当前主持人判定，不再硬编码匹配 agt_lead。
      const roleKey = m.kind === 'user' ? 'user'
        : m.kind === 'system' ? 'system'
        : (m.agentId && m.agentId === currentHostId) ? 'lead'
        // MARK:colorbar-fix — 原来写 aid.includes('ag')，但所有 id 都是 agt_ 开头，
        // 它永远命中，导致 antigravity 分支吃掉全部成员、后面 codex/muse 成死代码。
        : aid.includes('anti') ? 'antigravity'
        : aid.includes('codex') ? 'codex'
        : aid.includes('muse') ? 'muse'
        : 'member';
      const needsYou = isNeedsYouMsg(m);
      const cls = [
        m.kind === 'user' ? 'user' : (m.status === 'pending' ? 'pending' : (m.status === 'failed' ? 'failed' : '')),
        needsYou ? 'needs-you' : '',
      ].filter(Boolean).join(' ');
      const time = esc(String(m.createdAt || '').slice(11, 16));
      const hasAudit = Array.isArray(m.audit?.flags) && m.audit.flags.length > 0;
      const statusTag = m.status === 'pending' ? ' · 等待中'
        : (m.status === 'failed' ? ' · 失败'
        : (m.status === 'stopped' ? ' · 已停止'
        : (m.status === 'loop_broken' ? ' · 熔断'
        : (hasAudit ? ' · 审计警告' : ''))));
      const rawText = String(m.text || '');
      // MARK:msg-strip-injection — 先滤掉内部声明，再按长度折叠。原来是把全文直接
      // esc 出去，所以「六项声明 / 影响对象 / 回滚路径」这些全都摊在会话里。
      const clean = m.kind === 'user' ? { text: rawText.trim(), dropped: 0 } : stripInjection(rawText);
      const shown = clean.text || (m.status === 'failed' ? '执行失败' : '（这轮只有内部声明，已省略）');
      const CLIP = 420;
      let bodyPart;
      // MARK:md-lite — 正文一律走 mdLite（先转义再渲染粗体/行内代码），
      // 不再把 `**` 和反引号原样丢到界面上。
      if (m.status === 'failed') {
        bodyPart = '<div class="txt">' + esc(shown.slice(0, 8)) + '</div>' +
          (rawText.length > 8 ? '<details class="fold" data-mid="' + esc(m.id) + '"><summary>错误详情</summary><div class="fold-body">' + esc(rawText) + '</div></details>' : '');
      } else if (shown.length > CLIP) {
        bodyPart = '<div class="txt">' + mdLite(shown.slice(0, CLIP)) + '…</div>' +
          '<details class="fold" data-mid="' + esc(m.id) + '"><summary>展开全文 · ' + shown.length + ' 字</summary><div class="fold-body">' + mdLite(shown) + '</div></details>';
      } else {
        bodyPart = '<div class="txt">' + mdLite(shown) + '</div>';
      }
      const foldNote = clean.dropped ? '<div class="msg-tier">已隐去 ' + clean.dropped + ' 行内部声明</div>' : '';
      const tier = (a && a.model && a.model !== 'inherit') ? '<div class="msg-tier">' + esc(a.model) + '</div>' : '';
      return '<div class="msg ' + cls + '" data-agent="' + roleKey + '"' + (needsYou ? ' data-needs-you="1"' : '') + '><div class="msg-hd"><span class="who">' + esc(who) + '</span><span class="when">' + time + statusTag + '</span></div>' + bodyPart + foldNote + tier + '</div>';
    }).join('');
  }

  function roomHtml() {
    const room = (state.rooms && state.rooms[0]) || { messages: [], memberAgentIds: [] };
    const memberIds = room.memberAgentIds || [];
    const autoIds = room.autoMemberIds || ['agt_lead', 'agt_codex'];
    // MARK:members-all-visible — 原来默认只显示 autoMemberIds（lead+codex），
    // 于是 agy / gemini / muse / qwen 这些成员在栏里根本看不见、也就选不了。
    // 现在默认把全部成员都摆出来，bridgeEnabled 只作为"是否启用桥接类"的语义，不再过滤显示。
    const shownIds = memberIds.length ? memberIds : autoIds;
    const providerOf = (a) => (state.providers || []).find(p => p.id === a?.providerId || p.id === a?.id);
    // MARK:member-click-toggles — 判断人工态一律用 adminStatus（status 是派生的 idle/running），并补上 archived。
    const onlineCount = shownIds.filter(id => isAgentAdminActive(agentOf(id))).length;
    const selectedSet = new Set(resolveRoomTargetAgentIds(room));
    const memberBoxes = shownIds.map(id => {
      const a = agentOf(id); if (!a) return '';
      // MARK:default-auto-members — 左键点六边形切换「本轮是否点名」（橙金=本轮点名，亮青=在线未点名），
      // 初始仅 autoMemberIds 为点名态；右键或 Shift+点击才切 adminStatus 停用/恢复（停用态左键直接恢复并加入本轮）。
      const offline = !isAgentAdminActive(a);
      const selected = !offline && selectedSet.has(a.id);
      const name = String(a.name || '');
      const initial = name.replace(/^agt_/i, '').slice(0, 1).toUpperCase() || '?';
      const toggleTitle = offline
        ? name + '（已停用，点一下恢复并加入本轮）'
        : (selected
          ? name + '（本轮已点名，点击取消；右键/Shift+点 停用）'
          : name + '（在线未点名，点击加入本轮；右键/Shift+点 停用）');
      return '<div class="hex-member ' + (offline ? 'offline' : 'online') + '" data-member-card="' + esc(a.id) + '" data-admin-toggle="' + esc(a.id) + '" title="' + esc(toggleTitle) + '" role="button" tabindex="0">' +
        '<input type="checkbox" class="room-member" value="' + esc(a.id) + '"' + (selected ? ' checked' : '') + ' hidden>' +
        '<span class="hex-badge"><span class="hex-glyph">' + esc(initial) + '</span></span>' +
        '<span class="hex-name">' + esc(name) + '</span>' +
        '</div>';
    }).join('');
    const msgs = roomMessagesHtml(room);
    // MARK:project-filter — 选择器首位加入「全部项目」(value='') 并默认选中，不再回落到 projects()[0]
    const currentProject = uiState.projectId ? projects().find(p => p.id === uiState.projectId) : null;
    const currentProjectId = currentProject ? currentProject.id : '';
    const projectOpts = '<option value=""' + (!currentProjectId ? ' selected' : '') + '>全部项目</option>' +
      projects().map(p => '<option value="' + esc(p.id) + '"' + (p.id === currentProjectId ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('');
    // MARK:room-host-ui — 主持选择器：列出全部非归档且在成员表里的 agent，当前主持默认选中。
    const currentHostId = room.hostAgentId || memberIds[0] || 'agt_codex';
    const hostMembers = memberIds.map(id => agentOf(id)).filter(a => a && a.adminStatus !== 'archived');
    const hostOpts = hostMembers.map(a =>
      '<option value="' + esc(a.id) + '"' + (a.id === currentHostId ? ' selected' : '') + '>主持：' + esc(a.name || a.id) + '</option>'
    ).join('');
    const pendingProposals = proposals().filter(p => p.status === 'pending').length;
    // MARK:ag-model-picker — Antigravity 档位手动入口。只改 agt_antigravity 自己的 model，
    // 不动 provider 默认值，免得连带改掉 architect / reviewer。
    // MARK:agy-model-interface — 与 `agy models` 的实际输出保持一致（27 个），
    // 之前少了 hydrogen-low、argon 三档、gpt-oss-120b 等。末尾给一个「自定义」入口，
    // 以后 agy 上新模型不用改代码，直接在下拉旁边的输入框里敲模型 id 就行。
    const AG_MODEL_LIST = [
      ['gemini-4-neon-xhigh', 'Neon XHigh'], ['gemini-4-neon-high', 'Neon High'], ['gemini-4-neon-medium', 'Neon Med'], ['gemini-4-neon-low', 'Neon Low'],
      ['gemini-4-carbon-high', 'Carbon High'], ['gemini-4-carbon-medium', 'Carbon Med'], ['gemini-4-carbon-low', 'Carbon Low'],
      ['gemini-4-argon-high', 'Argon High'], ['gemini-4-argon-medium', 'Argon Med'], ['gemini-4-argon-low', 'Argon Low'],
      ['gemini-4-hydrogen-xhigh', 'Hydro XHigh'], ['gemini-4-hydrogen-high', 'Hydro High'], ['gemini-4-hydrogen-medium', 'Hydro Med'], ['gemini-4-hydrogen-low', 'Hydro Low'],
      ['gemini-pro-orchestrator-neon', 'Orch Neon'], ['gemini-pro-orchestrator', 'Orch Carbon'], ['gemini-pro-orchestrator-argon', 'Orch Argon'],
      ['claude-opus-5-5-high', 'Opus 5.5 High'], ['claude-opus-5-5-medium', 'Opus 5.5 Med'], ['claude-opus-5-5-low', 'Opus 5.5 Low'],
      ['claude-sonnet-5-5-high', 'Sonnet 5.5 High'], ['claude-sonnet-5-5-medium', 'Sonnet 5.5 Med'], ['claude-sonnet-5-5-low', 'Sonnet 5.5 Low'],
      ['gemini-3.8-flash-high', '3.8 Flash High'], ['gemini-3.8-flash-medium', '3.8 Flash Med'], ['gemini-3.8-flash-low', '3.8 Flash Low'],
      ['gpt-oss-120b-medium', 'GPT-OSS 120B']
    ];
    const agAgent = agents().find(a => a.id === 'agt_antigravity') || agents().find(a => a.providerId === 'antigravity');
    const agProv = agAgent ? providerOf(agAgent) : null;
    const agModel = (agAgent && agAgent.model && agAgent.model !== 'inherit') ? agAgent.model : (agProv?.model || 'gemini-4-carbon-medium');
    const knownAg = AG_MODEL_LIST.some(pair => pair[0] === agModel);
    const agModelOpts = (knownAg ? '' : '<option value="' + esc(agModel) + '" selected>' + esc(agModel) + '（当前·未在列表）</option>')
      + AG_MODEL_LIST.map(pair => '<option value="' + pair[0] + '"' + (pair[0] === agModel ? ' selected' : '') + '>' + pair[1] + '</option>').join('');
    return '<div class="room">' +
      '<div class="bridge-hud">' +
        '<div class="hud-left">' +
          '<span class="hud-online"><span class="hud-dot"></span><span><span class="num">' + onlineCount + '</span> 在线</span></span>' +
          '<select class="hud-select" id="room-project" title="当前项目">' + projectOpts + '</select>' +
          // MARK:newproject-inline — 入口藏在「更多 ▸ → 项目」里太深（用户实测反馈），在会议室顶栏工程选择器旁放一键新建入口。
          '<button type="button" class="iconbtn hud-add" id="newproject-inline" title="新建项目">＋</button>' +
          // MARK:room-host-ui — 会议室顶栏主持切换入口，切换后调用 /api/room/host 并环形轮转成员顺序。
          '<select class="hud-select" id="room-host" title="当前主持人（切换后成员环形轮转）">' + hostOpts + '</select>' +
        '</div>' +
        '<div class="hud-right">' +
          '<span class="hud-pending' + (pendingProposals ? ' has' : '') + '" id="room-pending-note">待确认 <span class="num">' + pendingProposals + '</span></span>' +
          '<select class="hud-tier" id="room-ag-model" title="Antigravity 模型档位（下一轮生效）">' + agModelOpts + '</select>' +
        // MARK:agy-model-interface — 自定义模型入口：agy 上新模型时直接敲 id 回车，
        // 不用改代码重打包。留空就是不改。
        '<input class="hud-tier" id="room-ag-model-custom" placeholder="自定义 id ↵" title="输入 agy 模型 id 后回车应用" style="width:130px">' +
        // MARK:newest-first — 顺序开关：默认「新↑旧↓」（最新置顶），点一下切回传统聊天顺序。
        '<button type="button" class="hud-tier" id="room-order" title="切换消息顺序：最新置顶 / 传统聊天">' +
          (uiState.newestFirst === false ? '旧↑新↓' : '新↑旧↓') + '</button>' +
        '</div>' +
      '</div>' +
      // MARK:no-risk-banner — 协议横幅整个删掉；工程纪律靠 AGENTS.md 与注入提示词的 RISK_PROTOCOL 约束，接口不做 riskAccepted 校验。
      '<div class="bridge-stage">' +
        '<aside class="bridge-left"><div class="rail-k">MEMBERS</div><div class="members">' + memberBoxes + '</div></aside>' +
        '<div class="bridge-center">' +
          '<div class="room-log">' + (msgs || '<div class="empty">暂无讨论</div>') + '</div>' +
          '<div class="bridge-input-wrap"><textarea class="room-input" id="room-input" placeholder="对所有人说……">' + esc(uiState.input || '') + '</textarea></div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function phasesHtml() {
    return '<div class="row" style="margin-bottom:10px"><div class="col"></div><button class="btn primary" id="newphase">＋ 新阶段</button></div>' +
      '<div class="list">' + (phases().length ? phases().map(p => '<div class="item"><span class="stat-corner">' + (Number(p.progress) || 0) + '%</span><strong>' + esc(p.name) + '</strong> <span class="pill">' + esc(p.status || 'planned') + '</span>' +
      (projectOf(p.projectId)?.name ? '<div class="muted">' + esc(projectOf(p.projectId).name) + '</div>' : '') +
      (p.goal ? '<details class="fold"><summary>阶段描述</summary><div class="fold-body">' + esc(p.goal) + '</div></details>' : '') + '</div>').join('') : '<div class="empty">暂无阶段</div>') + '</div>';
  }

  function handoffsHtml() {
    const list = (state.handoffs || []).slice().reverse();
    return '<div class="row" style="margin-bottom:10px"><div class="col"></div><button class="btn primary" id="newhandoff">＋ 新交接</button></div>' +
      '<div class="list">' + (list.length ? list.map(h => '<div class="item"><strong>' + esc(h.goal) + '</strong> <span class="pill">' + esc(h.status) + '</span><div class="muted">' + esc(agentOf(h.from)?.name || '成员') + ' → ' + esc(agentOf(h.to)?.name || '成员') + (projectOf(h.projectId)?.name ? ' · ' + esc(projectOf(h.projectId).name) : '') + '</div>' +
        (h.completion ? '<details class="fold"><summary>完成条件</summary><div class="fold-body">' + esc(h.completion) + '</div></details>' : '') +
        (h.status === 'offered' ? '<div class="formbar" style="margin-top:8px"><button class="btn" data-handoff="' + esc(h.id) + '" data-hstatus="accepted">接受</button><button class="btn primary" data-handoff="' + esc(h.id) + '" data-hstatus="done">完成</button></div>' : '') +
        '</div>').join('') : '<div class="empty">暂无交接</div>') + '</div>';
  }

  function proposalsHtml() {
    const list = proposals().slice().reverse();
    return '<div class="list">' + (list.length ? list.map(p => {
      const detailLines = [p.why ? '原因：' + p.why : '', p.impact ? '影响：' + p.impact : '', p.rollback ? '回滚：' + p.rollback : ''].filter(Boolean).join('\n');
      return '<div class="item"><strong>' + esc(p.title) + '</strong> <span class="pill ' + esc(p.status) + '">' + esc(p.status) + '</span><span class="pill">' + esc(p.kind) + '</span>' +
        (projectOf(p.projectId)?.name ? '<div class="muted">' + esc(projectOf(p.projectId).name) + '</div>' : '') +
        (detailLines ? '<details class="fold"><summary>原因 / 影响 / 回滚</summary><div class="fold-body">' + esc(detailLines) + '</div></details>' : '') +
        (p.status === 'pending' ? '<div class="formbar" style="margin-top:8px"><button class="btn danger" data-proposal="' + esc(p.id) + '" data-decision="rejected">拒绝</button><button class="btn primary" data-proposal="' + esc(p.id) + '" data-decision="approved">批准</button></div>' : '<div class="muted" style="margin-top:6px">决定：' + esc(p.decidedBy || '') + ' ' + esc(String(p.decidedAt || '').slice(11, 16)) + '</div>') + '</div>';
    }).join('') : '<div class="empty">暂无提案</div>') + '</div>';
  }

  function bodyHtml() {
    if (!state) return '<div class="empty">加载中……</div>';
    if (tab === 'room') return roomHtml();
    if (tab === 'phases') return phasesHtml();
    if (tab === 'handoffs') return handoffsHtml();
    if (tab === 'proposals') return proposalsHtml();
    if (tab === 'board') return boardHtml();
    if (tab === 'projects') return projectsHtml();
    if (tab === 'agents') return agentsHtml();
    if (tab === 'runs') return runsHtml();
    return overviewHtml();
  }

  // 切换 Antigravity 档位：只改本地 state 与提示条，绝不调用 render()，
  // 否则用户刚点选的下拉会在同一瞬间被重建、选中项回弹。
  async function changeAntigravityModel(model) {
    const ag = agents().find(a => a.id === 'agt_antigravity') || agents().find(a => a.providerId === 'antigravity');
    if (!ag) { setNotice('找不到 Antigravity agent', true); return; }
    try {
      const body = {
        id: ag.id, name: ag.name, role: ag.role, description: ag.description || '',
        model: model, projectIds: ag.projectIds || [], maxParallel: ag.maxParallel || 1,
        // MARK:agent-provider — 带上 providerId，避免 upsert 时把绑定冲成空。
        providerId: ag.providerId || 'antigravity'
      };
      if (ag.instructions !== undefined) body.instructions = ag.instructions;
      await api('/api/agent', { method: 'POST', body: JSON.stringify(body) });
      ag.model = model;
      setNotice('Antigravity → ' + model + '（下一轮生效）');
    } catch (e) {
      setNotice('切换模型失败：' + e.message, true);
    }
  }

  function renderRoomLive() {
    const room = (state.rooms && state.rooms[0]) || { messages: [] };
    const log = root.querySelector('.room-log');
    if (!log) { render(); return; }
    const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 24;
    const atTop = log.scrollTop <= 24;
    const top = log.scrollTop;
    // MARK:keep-details-open — 这里是 5 秒轮询的增量刷新，每次都会重建 innerHTML，
    // 之前把用户刚展开的 <details>（长回复「展开全文」）一起冲掉，看起来就是"几秒后自动缩回"。
    // 刷新前记住哪些 details 是打开的，重建后按同样的位置恢复。
    // MARK:details-by-id — 原来用位置下标记录展开状态，但默认 newestFirst=true
    // （最新在顶部），新消息一插进来下标全部 +1，恢复时就会把展开态贴到错误的消息上。
    // 改成按消息 id 记。
    const openIds = new Set();
    log.querySelectorAll('details[data-mid]').forEach((d) => { if (d.open) openIds.add(d.getAttribute('data-mid')); });
    log.innerHTML = roomMessagesHtml(room) || '<div class="empty">还没有讨论。</div>';
    if (openIds.size) {
      log.querySelectorAll('details[data-mid]').forEach((d) => {
        if (openIds.has(d.getAttribute('data-mid'))) d.open = true;
      });
    }
    // MARK:newest-first — 倒序时「最新」在顶部，所以要贴顶而不是贴底；正序维持原行为。
    if (uiState.newestFirst === false) {
      if (atBottom) log.scrollTop = log.scrollHeight; else log.scrollTop = top;
    } else {
      if (atTop || top === 0) log.scrollTop = 0; else log.scrollTop = top;
    }
    const note = root.getElementById('room-pending-note');
    if (note) {
      const n = proposals().filter(p => p.status === 'pending').length;
      note.innerHTML = '待确认 <span class="num">' + n + '</span>';
      note.className = 'hud-pending' + (n ? ' has' : '');
    }
    updateNeedsYouBadge();
  }

  function render() {
    captureRoomUi();
    updateNeedsYouBadge();
    $('tabs').innerHTML = tabsHtml();
    $('body').innerHTML = '<div class="notice ' + (noticeErr ? 'err' : '') + '" style="' + (notice ? '' : 'display:none') + '">' + esc(notice) + '</div>' + bodyHtml();
    root.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { captureRoomUi(); tab = b.getAttribute('data-tab'); render(); });
    // MARK:tabs-slim — "更多"只切换展开，不调用 render()，否则刚展开就被整体重建收回去
    const tabMore = root.getElementById('tab-more');
    if (tabMore) tabMore.onclick = (e) => {
      e.stopPropagation();
      const box = root.getElementById('tab-extra');
      if (!box) return;
      const open = box.style.display !== 'none';
      box.style.display = open ? 'none' : 'contents';
      tabMore.textContent = open ? '更多 ▸' : '更多 ▾';
    };
    const nt = root.getElementById('newtask'); if (nt) nt.onclick = () => openTaskForm();
    const np = root.getElementById('newproject'); if (np) np.onclick = () => openProjectForm();
    // MARK:newproject-inline — 会议室顶栏工程选择器旁「＋」按钮直达新建项目表单
    const npi = root.getElementById('newproject-inline'); if (npi) npi.onclick = () => openProjectForm();
    // MARK:archive-project — 工程列表项「归档」按钮：二次确认后传全量字段置 status='archived' 并刷新
    root.querySelectorAll('[data-archive-project]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-archive-project');
        const p = projectOf(id);
        if (!p) return;
        if (!confirm('归档「' + p.name + '」？归档后从列表隐藏，但历史消息与日志保留。')) return;
        try {
          await api('/api/project', { method:'POST', body: JSON.stringify({
            id: p.id, name: p.name, path: p.path, description: p.description ?? '', status: 'archived'
          }) });
          if (uiState.projectId === p.id) {
            uiState.projectId = ''; uiState.phaseId = '';
            try { localStorage.removeItem('dsh_multiagent_projectId'); } catch {}
          }
          setNotice('已归档「' + p.name + '」');
          await refresh();
        } catch (e) { setNotice('归档失败：' + e.message, true); }
      };
    });
    const na = root.getElementById('newagent'); if (na) na.onclick = () => openAgentForm();
    const nph = root.getElementById('newphase'); if (nph) nph.onclick = () => openPhaseForm();
    const nhf = root.getElementById('newhandoff'); if (nhf) nhf.onclick = () => openHandoffForm();
    root.querySelectorAll('[data-handoff]').forEach(el => el.onclick = () => updateHandoff(el.getAttribute('data-handoff'), el.getAttribute('data-hstatus')));
    const rag = root.getElementById('room-ag-model'); if (rag) rag.onchange = () => changeAntigravityModel(rag.value);
    // MARK:newest-first — 顺序切换：翻转状态后重渲染，并把滚动位置放在「最新」那一端。
    const ro = root.getElementById('room-order');
    if (ro) ro.onclick = () => {
      uiState.newestFirst = !uiState.newestFirst;
      render();
      const log = root.querySelector('.room-log');
      if (log) log.scrollTop = uiState.newestFirst === false ? log.scrollHeight : 0;
    };
    // MARK:agy-model-interface — 自定义 id 回车即应用；清空并回车则提示不动。
    const ragc = root.getElementById('room-ag-model-custom');
    if (ragc) ragc.onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      const v = String(ragc.value || '').trim();
      if (!v) { setNotice('输入 agy 模型 id 后回车，例如 claude-opus-5-5-high'); return; }
      changeAntigravityModel(v);
      ragc.value = '';
    };
    root.querySelectorAll('[data-proposal]').forEach(el => el.onclick = () => decideProposal(el.getAttribute('data-proposal'), el.getAttribute('data-decision')));
    const rp = root.getElementById('room-project');
    if (rp) rp.onchange = () => {
      uiState.projectId = rp.value;
      uiState.phaseId = '';
      try {
        if (rp.value) localStorage.setItem('dsh_multiagent_projectId', rp.value);
        else localStorage.removeItem('dsh_multiagent_projectId');
      } catch {}
      render();
    };
    // MARK:room-host-ui — 切换主持：调用 POST /api/room/host，成功后刷新面板并提示轮转结果。
    const rh = root.getElementById('room-host');
    if (rh) rh.onchange = async () => {
      const nextId = rh.value;
      const nextName = agentOf(nextId)?.name || nextId;
      try {
        await api('/api/room/host', { method: 'POST', body: JSON.stringify({ agentId: nextId }) });
        await refresh();
        setNotice('主持已切到 ' + nextName + '，成员已轮转');
      } catch (e) {
        setNotice('切换主持失败：' + e.message, true);
        await refresh();
      }
    };
    // MARK:remove-undeclared-rph-rrd — 原来此处残留未声明变量 rph / rrd，每次 render() 必抛
    // ReferenceError: rph is not defined，阻断后面 .room-member / #room-input / [data-task] 的全部事件绑定，
    // 并让 refresh() 一直提示「读取失败：rph is not defined」。同步清理已无 DOM 节点的死绑定。
    // MARK:default-auto-members — 左键点六边形切换本轮点名（活跃成员不写 adminStatus，仅改本轮选择）；
    // 停用成员左键自动恢复并加入本轮；右键或 Shift+点切换长期 adminStatus（active <-> offline）。
    const toggleAdminOf = async (el, includeAfterRestore) => {
      if (el.dataset.busy === '1') return;
      const id = el.getAttribute('data-member-card') || el.getAttribute('data-admin-toggle');
      const a = agentOf(id);
      if (!a) return;
      const wasOffline = !isAgentAdminActive(a);
      const next = wasOffline ? 'active' : 'offline';
      const name = a.name || id;
      el.dataset.busy = '1';
      el.style.opacity = '.5';
      try {
        await api('/api/agent', { method: 'POST', body: JSON.stringify({ id: a.id, name: a.name, adminStatus: next }) });
        if (wasOffline && includeAfterRestore) {
          const room = (state && state.rooms && state.rooms[0]) || {};
          const cur = new Set(resolveRoomTargetAgentIds(room));
          cur.add(id);
          uiState.selectedMemberIds = Array.from(cur);
          uiState.memberSelectionTouched = true;
        } else if (!wasOffline && uiState.memberSelectionTouched && Array.isArray(uiState.selectedMemberIds)) {
          uiState.selectedMemberIds = uiState.selectedMemberIds.filter(x => x !== id);
        }
        await refresh();
        setNotice(name + (wasOffline ? (includeAfterRestore ? ' 已恢复并加入本轮召集' : ' 已恢复') : ' 已停用，不参与讨论'));
      } catch (err) {
        setNotice('切换 ' + name + ' 失败：' + err.message, true);
        await refresh();
      } finally {
        delete el.dataset.busy;
        el.style.opacity = '';
      }
    };
    const toggleMemberSelect = (el) => {
      const id = el.getAttribute('data-member-card') || el.getAttribute('data-admin-toggle');
      const a = agentOf(id);
      if (!a) return;
      if (!isAgentAdminActive(a)) { toggleAdminOf(el, true); return; }
      const room = (state && state.rooms && state.rooms[0]) || {};
      const cur = new Set(resolveRoomTargetAgentIds(room));
      let added = false;
      if (cur.has(id)) cur.delete(id);
      else { cur.add(id); added = true; }
      uiState.selectedMemberIds = Array.from(cur);
      uiState.memberSelectionTouched = true;
      syncMemberCardsDom(room);
      setNotice((a.name || id) + (added ? ' 已加入本轮召集' : ' 已移出本轮召集') + '（当前 ' + uiState.selectedMemberIds.length + ' 人）');
    };
    root.querySelectorAll('[data-member-card]').forEach(el => {
      el.onclick = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (e.shiftKey) toggleAdminOf(el, false);
        else toggleMemberSelect(el);
      };
      el.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); toggleAdminOf(el, false); };
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMemberSelect(el); }
      };
    });
    const ri = root.getElementById('room-input'); if (ri) ri.oninput = () => { uiState.input = ri.value; };
    root.querySelectorAll('[data-task]').forEach(el => el.onclick = () => openTaskDetail(el.getAttribute('data-task')));
  }

  function showModal(html) { $('modalbox').innerHTML = html; $('modal').classList.add('open'); }
  function closeModal() { $('modal').classList.remove('open'); $('modalbox').innerHTML = ''; }

  // MARK:newproject-inline — 表单补齐默认成员与首阶段，建完自动切到新工程并绑定成员/建首阶段，打通协同机制
  function openProjectForm() {
    const room = (state && state.rooms && state.rooms[0]) || {};
    const defaultMembers = new Set(room.memberAgentIds || []);
    const activeAgents = agents().filter(a => a && a.adminStatus !== 'archived');
    const memberChecks = activeAgents.map(a =>
      '<label><input type="checkbox" class="f-member" value="' + esc(a.id) + '"' + (defaultMembers.has(a.id) ? ' checked' : '') + '> ' + esc(a.name || a.id) + '</label>'
    ).join('');
    showModal(
      '<h3>新建项目</h3>' +
      '<label>名称</label><input id="f-name" placeholder="例如：新桥">' +
      '<label>绝对路径</label><input id="f-path" placeholder="D:\\work-0\\项目">' +
      '<label>描述</label><textarea id="f-desc"></textarea>' +
      '<label>默认成员（建完自动绑定到新工程）</label><div class="checks">' + (memberChecks || '<span class="muted">暂无可用成员</span>') + '</div>' +
      '<label>首阶段名（可空）</label><input id="f-phase" placeholder="例如：P1 启动与接入（留空跳过）">' +
      '<div class="formbar"><button class="btn" id="f-cancel">取消</button><button class="btn primary" id="f-save">保存</button></div>'
    );
    root.getElementById('f-cancel').onclick = closeModal;
    const saveBtn = root.getElementById('f-save');
    saveBtn.onclick = async () => {
      const nameVal = root.getElementById('f-name').value;
      const pathVal = root.getElementById('f-path').value;
      const descVal = root.getElementById('f-desc').value;
      const selectedAgentIds = [...root.querySelectorAll('#modalbox .f-member:checked')].map(x => x.value);
      const firstPhaseName = String(root.getElementById('f-phase')?.value || '').trim();
      saveBtn.disabled = true;
      try {
        const res = await api('/api/project', { method:'POST', body: JSON.stringify({ name: nameVal, path: pathVal, description: descVal }) });
        const proj = res && res.project;
        const newId = proj && proj.id;
        const projName = (proj && proj.name) || String(nameVal || '').trim();
        closeModal();
        if (newId) {
          uiState.projectId = newId;
          uiState.phaseId = '';
          try { localStorage.setItem('dsh_multiagent_projectId', newId); } catch {}
          // 同步当前 DOM 的 #room-project，防止随后 refresh()/render() 中的 captureRoomUi() 把 uiState.projectId 冲回旧值
          const rp = root.getElementById('room-project');
          if (rp) {
            if (![...rp.options].some(o => o.value === newId)) {
              const opt = document.createElement('option');
              opt.value = newId;
              opt.textContent = projName || newId;
              rp.appendChild(opt);
            }
            rp.value = newId;
          }
        }
        let boundCount = 0;
        let phaseCreated = false;
        const errors = [];
        if (newId && selectedAgentIds.length) {
          for (const aid of selectedAgentIds) {
            const a = agentOf(aid);
            if (!a) continue;
            try {
              const nextProjectIds = Array.from(new Set([...(Array.isArray(a.projectIds) ? a.projectIds : []), newId]));
              const body = {
                id: a.id,
                name: a.name,
                role: a.role,
                description: a.description || '',
                model: a.model || 'inherit',
                providerId: a.providerId,
                maxParallel: a.maxParallel || 1,
                projectIds: nextProjectIds
              };
              if (a.instructions !== undefined) body.instructions = a.instructions;
              await api('/api/agent', { method: 'POST', body: JSON.stringify(body) });
              boundCount++;
            } catch (e) {
              errors.push((a.name || aid) + '：' + e.message);
            }
          }
        }
        if (newId && firstPhaseName) {
          try {
            await api('/api/phase', { method: 'POST', body: JSON.stringify({ projectId: newId, name: firstPhaseName, goal: '', status: 'planned', progress: 0 }) });
            phaseCreated = true;
          } catch (e) {
            errors.push('首阶段：' + e.message);
          }
        }
        await refresh();
        setNotice(
          '已创建「' + projName + '」并切换到该工程' +
          (boundCount ? '，已绑定 ' + boundCount + ' 个成员' : '') +
          (phaseCreated ? '，已建首阶段' : '') +
          (errors.length ? '（部分失败：' + errors.join('；') + '）' : ''),
          errors.length > 0
        );
      } catch(e) {
        saveBtn.disabled = false;
        setNotice(e.message, true);
      }
    };
  }

  function openPhaseForm() {
    const opts = projects().map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
    showModal('<h3>新建阶段</h3><label>项目</label><select id="p-project">' + opts + '</select><label>阶段名</label><input id="p-name" placeholder="例如：P1 回合锁"><label>阶段目标</label><textarea id="p-goal"></textarea><label>状态</label><select id="p-status"><option>planned</option><option>active</option><option>review</option><option>done</option></select><label>进度 %</label><input id="p-progress" type="number" min="0" max="100" value="0">' +
      '<div class="formbar"><button class="btn" id="p-cancel">取消</button><button class="btn primary" id="p-save">保存</button></div>');
    root.getElementById('p-cancel').onclick = closeModal;
    root.getElementById('p-save').onclick = async () => {
      try {
        await api('/api/phase', { method:'POST', body: JSON.stringify({ projectId: root.getElementById('p-project').value, name: root.getElementById('p-name').value, goal: root.getElementById('p-goal').value, status: root.getElementById('p-status').value, progress: Number(root.getElementById('p-progress').value) }) });
        closeModal(); setNotice('阶段已保存'); await refresh();
      } catch(e) { setNotice(e.message, true); }
    };
  }

  function openHandoffForm() {
    const agentOpts = agents().map(a => '<option value="' + esc(a.id) + '">' + esc(a.name) + '</option>').join('');
    const opts = projects().map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
    showModal('<h3>新建 typed handoff</h3><div class="form"><div><label>From</label><select id="h-from">' + agentOpts + '</select></div><div><label>To</label><select id="h-to">' + agentOpts + '</select></div></div><label>项目</label><select id="h-project"><option value="">未绑定</option>' + opts + '</select><label>目标</label><textarea id="h-goal" placeholder="要对方完成什么"></textarea><label>完成条件</label><textarea id="h-completion" placeholder="怎样算完成、要交什么证据"></textarea><label>引用（每行一条）</label><textarea id="h-refs" placeholder="msg_... / D:/work-0/..."></textarea><label>写策略</label><select id="h-write"><option value="read_only">只读</option><option value="propose">只提案</option><option value="apply">可写</option></select>' +
      '<div class="formbar"><button class="btn" id="h-cancel">取消</button><button class="btn primary" id="h-save">创建</button></div>');
    const curRoom = (state && state.rooms && state.rooms[0]) || {};
    if (root.getElementById('h-from')) root.getElementById('h-from').value = curRoom.hostAgentId || (curRoom.memberAgentIds || [])[0] || 'agt_codex';
    if (root.getElementById('h-to')) root.getElementById('h-to').value = 'agt_codex';
    root.getElementById('h-cancel').onclick = closeModal;
    root.getElementById('h-save').onclick = async () => {
      try {
        const references = root.getElementById('h-refs').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        await api('/api/handoff', { method:'POST', body: JSON.stringify({ from: root.getElementById('h-from').value, to: root.getElementById('h-to').value, projectId: root.getElementById('h-project').value, goal: root.getElementById('h-goal').value, completion: root.getElementById('h-completion').value, references, writePolicy: { mode: root.getElementById('h-write').value, paths: [] } }) });
        closeModal(); setNotice('交接已创建'); await refresh();
      } catch(e) { setNotice(e.message, true); }
    };
  }

  async function updateHandoff(id, status) {
    try {
      await api('/api/handoff/update', { method:'POST', body: JSON.stringify({ id, status }) });
      setNotice('交接状态：' + status); await refresh();
    } catch(e) { setNotice(e.message, true); }
  }

  async function decideProposal(id, decision) {
    const word = decision === 'approved' ? '批准' : '拒绝';
    if (!confirm('确认' + word + '这个提案？')) return;
    try {
      await api('/api/proposal/decide', { method:'POST', body: JSON.stringify({ id, decision, by:'user' }) });
      setNotice('提案已' + word); await refresh();
    } catch(e) { setNotice(e.message, true); }
  }

  async function summarizeRoom() {
    try {
      const projectId = root.getElementById('room-project')?.value || '';
      const phaseId = uiState.phaseId || (state.phases || []).find(p => p.status === 'active')?.id || '';
      await api('/api/room/summary', { method:'POST', body: JSON.stringify({ projectId, phaseId }) });
      setNotice('阶段总结已生成'); await refresh();
    } catch(e) { setNotice(e.message, true); }
  }

  function openAgentForm() {
    const checks = projects().map(p => '<label><input type="checkbox" value="' + esc(p.id) + '"> ' + esc(p.name) + '</label>').join('');
    // MARK:agent-provider — 原表单没有 provider 选择，保存时也就不带 providerId，
    // 于是新建的 agent 永远路由不到模型（「终末协议0017」下五个空绑定就是这么来的）。
    const provOpts = (state.providers || []).map(p => '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + ' · ' + esc(p.kind || '-') + '</option>').join('');
    showModal('<h3>新建 Agent</h3><label>名称</label><input id="a-name" placeholder="例如：实现者"><div class="form"><div><label>角色</label><input id="a-role" value="builder"></div><div><label>模型</label><input id="a-model" value="inherit"></div></div><label>执行通道（provider）</label><select id="a-prov">' + provOpts + '</select><label>描述</label><textarea id="a-desc"></textarea><label>项目</label><div class="checks">' + checks + '</div>' +
      '<div class="formbar"><button class="btn" id="a-cancel">取消</button><button class="btn primary" id="a-save">保存</button></div>');
    root.getElementById('a-cancel').onclick = closeModal;
    root.getElementById('a-save').onclick = async () => {
      try {
        const projectIds = [...root.querySelectorAll('.checks input:checked')].map(x => x.value);
        await api('/api/agent', { method:'POST', body: JSON.stringify({ name: root.getElementById('a-name').value, role: root.getElementById('a-role').value, model: root.getElementById('a-model').value, providerId: root.getElementById('a-prov').value, description: root.getElementById('a-desc').value, projectIds }) });
        closeModal(); setNotice('Agent 已保存'); await refresh();
      } catch(e) { setNotice(e.message, true); }
    };
  }

  function openTaskForm() {
    const opts = projects().map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
    showModal('<h3>新建任务</h3><label>项目</label><select id="t-proj">' + opts + '</select><label>标题</label><input id="t-title" placeholder="例如：把 X 契约接进 actionbus"><label>背景 / 约束</label><textarea id="t-brief"></textarea><label>验收</label><textarea id="t-accept"></textarea><div class="form"><div><label>优先级</label><select id="t-pri"><option>P0</option><option selected>P1</option><option>P2</option><option>P3</option></select></div></div>' +
      '<div class="formbar"><button class="btn" id="t-cancel">取消</button><button class="btn primary" id="t-save">保存</button></div>');
    root.getElementById('t-cancel').onclick = closeModal;
    root.getElementById('t-save').onclick = async () => {
      try { await api('/api/task', { method:'POST', body: JSON.stringify({ projectId: root.getElementById('t-proj').value, title: root.getElementById('t-title').value, brief: root.getElementById('t-brief').value, acceptance: root.getElementById('t-accept').value, priority: root.getElementById('t-pri').value }) }); closeModal(); setNotice('任务已创建'); await refresh(); }
      catch(e) { setNotice(e.message, true); }
    };
  }

  function openTaskDetail(id) {
    const t = tasks().find(x => x.id === id);
    if (!t) return;
    // MARK:task-agent-all-groups — 去掉 projectIds 过滤，全部 agent 按 provider kind 进 optgroup（可执行/桥接/停用），标注职责与模型档位
    const roleLabelMap = { lead: '主持', architect: '架构', builder: '实现', reviewer: '审查', researcher: '研究', ops: '运维', external: '外部' };
    const providerOf = (a) => (state.providers || []).find(p => p.id === a?.providerId || p.id === a?.id);
    const groups = { exec: [], bridge: [], disabled: [] };
    agents().forEach((a) => {
      const p = providerOf(a);
      const isOff = a.adminStatus === 'offline' || a.adminStatus === 'disabled' || a.adminStatus === 'archived' || p?.status === 'disabled' || p?.status === 'offline' || p?.status === 'missing';
      const isBridge = p && (p.kind === 'app' || p.kind === 'web');
      const roleTxt = roleLabelMap[a.role || p?.role] || a.role || p?.role || '协作';
      const modelTxt = (a.model && a.model !== 'inherit') ? a.model : (p?.model || a.model || 'default');
      const label = [a.name, roleTxt, modelTxt].filter(Boolean).join(' · ');
      const opt = '<option value="' + esc(a.id) + '"' + (t.agentId === a.id ? ' selected' : '') + '>' + esc(label) + '</option>';
      if (isOff) groups.disabled.push(opt);
      else if (isBridge) groups.bridge.push(opt);
      else groups.exec.push(opt);
    });
    const mkGroup = (title, list) => list.length ? '<optgroup label="' + title + '">' + list.join('') + '</optgroup>' : '';
    const agentOpts = '<option value=""' + (!t.agentId ? ' selected' : '') + '>不指定</option>' +
      mkGroup('可执行', groups.exec) +
      mkGroup('桥接', groups.bridge) +
      mkGroup('停用', groups.disabled);
    const statusOpts = ['backlog','ready','running','review','done','blocked'].map(s => '<option' + (t.status === s ? ' selected' : '') + '>' + s + '</option>').join('');
    showModal('<h3>' + esc(t.title) + '</h3>' + (projectOf(t.projectId)?.name ? '<div class="muted">' + esc(projectOf(t.projectId).name) + '</div>' : '') +
      '<label>状态</label><select id="d-status">' + statusOpts + '</select><label>执行 Agent</label><select id="d-agent">' + agentOpts + '</select>' +
      '<label>背景</label><div class="pre">' + esc(t.brief || '（无）') + '</div><label>验收</label><div class="pre">' + esc(t.acceptance || '（无）') + '</div>' +
      '<label>派发结果</label><div class="pre" id="d-prompt">' + esc('选择成员后点“派发”') + '</div>' +
      '<div class="formbar"><button class="btn" id="d-close">关闭</button><button class="btn" id="d-save">保存状态</button><button class="btn primary" id="d-dispatch">派发</button></div>');
    root.getElementById('d-close').onclick = closeModal;
    root.getElementById('d-save').onclick = async () => {
      try { await api('/api/task/update', { method:'POST', body: JSON.stringify({ id:t.id, status:root.getElementById('d-status').value, agentId:root.getElementById('d-agent').value }) }); setNotice('任务已更新'); closeModal(); await refresh(); }
      catch(e) { setNotice(e.message, true); }
    };
    root.getElementById('d-dispatch').onclick = async () => {
      const agentId = root.getElementById('d-agent').value;
      if (!agentId) { setNotice('先选择一个 Agent', true); return; }
      try {
        const r = await api('/api/task/dispatch', { method:'POST', body: JSON.stringify({ taskId:t.id, agentId }) });
        root.getElementById('d-prompt').textContent = r.prompt;
        expectedActiveUntil = Date.now() + 20000;
        startPolling();
        setNotice('已派发并在后台执行，可在「运行」或刷新看板查看状态。');
        await refresh();
      } catch(e) { setNotice(e.message, true); }
    };
  }

  // MARK:dead-bridge-modals-removed — 原 openAgentApp / openRoomPrompt 对应的 [data-open-agent] / [data-prompt]
  // 早已不在任何 HTML 模板里输出（且后端 slimMsg 已剥除 prompt），属于不可达死代码，予以删除。

  async function sendRoom() {
    const input = root.getElementById('room-input');
    const text = (input?.value || '').trim();
    if (!text) { setNotice('先说点什么', true); return; }
    // MARK:default-auto-members — 默认只带 autoMemberIds（活跃成员）；用户本轮点过成员卡才按用户选择发送。
    const room = (state && state.rooms && state.rooms[0]) || {};
    const agentIds = resolveRoomTargetAgentIds(room);
    if (!agentIds.length) { setNotice('至少选择一位活跃成员', true); return; }
    const projectId = root.getElementById('room-project')?.value || '';
    const phaseId = uiState.phaseId || (state.phases || []).find(p => p.status === 'active')?.id || '';
    const round = Math.max(1, Number(uiState.round) || 1);
    try {
      // MARK:shadow-manual — 只有用户真的点过成员卡才传 agentIds；否则让后端按 autoMemberIds 解析，
      // Shadow 的 actual 才能记到真实成员列表，而不是永远记成 "manual"（32/32 全污染的根本原因）。
      const manualAgentIds = uiState.memberSelectionTouched ? agentIds : undefined;
      await api('/api/room/send', { method:'POST', body: JSON.stringify({ text, ...(manualAgentIds ? { agentIds: manualAgentIds } : {}), projectId, phaseId, round, totalRounds:3, bridgeEnabled: uiState.bridgeEnabled }) });
      if (input) input.value = '';
      uiState.input = '';
      uiState.memberSelectionTouched = false;
      uiState.selectedMemberIds = null;
      syncMemberCardsDom(room);
      expectedActiveUntil = Date.now() + 20000;
      startPolling();
      setNotice('已召集 ' + agentIds.length + ' 位成员；正在后台执行，结果会自动刷新。');
      await refresh();
    } catch(e) { setNotice(e.message, true); }
  }


  async function autoDiscuss() {
    const input = root.getElementById('room-input');
    const text = (input?.value || '').trim();
    if (!text) { setNotice('先说点什么', true); return; }
    // MARK:default-auto-members — 自动讨论与单轮召集使用同一套默认 autoMemberIds / 手动点名逻辑。
    const room = (state && state.rooms && state.rooms[0]) || {};
    const agentIds = resolveRoomTargetAgentIds(room);
    if (!agentIds.length) { setNotice('至少选择一位活跃成员', true); return; }
    const projectId = root.getElementById('room-project')?.value || '';
    const phaseId = uiState.phaseId || (state.phases || []).find(p => p.status === 'active')?.id || '';
    const rounds = Math.max(2, Number(uiState.totalRounds) || 2);
    try {
      // MARK:shadow-manual — 同上，自动讨论也只在手动点名时传 agentIds。
      const manualAgentIds = uiState.memberSelectionTouched ? agentIds : undefined;
      await api('/api/room/orchestrate', { method:'POST', body: JSON.stringify({ text, ...(manualAgentIds ? { agentIds: manualAgentIds } : {}), projectId, phaseId, autoRounds: rounds }) });
      if (input) input.value = '';
      uiState.input = '';
      uiState.memberSelectionTouched = false;
      uiState.selectedMemberIds = null;
      syncMemberCardsDom(room);
      expectedActiveUntil = Date.now() + 20000;
      startPolling();
      setNotice('自动讨论已启动（' + agentIds.length + ' 人 · ' + rounds + ' 轮）');
      await refresh();
    } catch(e) { setNotice(e.message, true); }
  }


  async function stopDiscuss() {
    try {
      await api('/api/room/orchestrate/stop', { method:'POST', body: '{}' });
      setNotice('已请求停止，当前轮结束后停止');
      await refresh();
    } catch(e) { setNotice(e.message, true); }
  }

  // MARK:poll-timer-lifecycle / MARK:poll-smart-lifecycle — 展开面板时刷新并按需启停轮询；收起或页面隐藏时停表；切回前台时补刷一次。
  $('fab').onclick = () => { $('panel').classList.add('open'); refresh(); };
  $('close').onclick = () => { $('panel').classList.remove('open'); stopPolling(); };
  $('refresh').onclick = () => refresh(false);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (isPanelOpen()) refresh(true);
  });
  // MARK:needs-you-badge — 点击顶部「需要你」角标：切到会议室并切换仅看待处理消息筛选，同时定位到首条待处理消息
  const needsYouBtn = $('needs-you-badge');
  if (needsYouBtn) needsYouBtn.onclick = () => {
    captureRoomUi();
    if (tab !== 'room') {
      tab = 'room';
      uiState.onlyNeedsYou = true;
    } else {
      uiState.onlyNeedsYou = !uiState.onlyNeedsYou;
    }
    render();
    const log = root.querySelector('.room-log');
    if (log) {
      const target = log.querySelector('.msg[data-needs-you="1"]');
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } else {
        log.scrollTop = 0;
      }
    }
  };
  // MARK:radial-menu — 五项悬浮六边形蜂巢轮盘交互（不改 api/state，不触发全量 render）
  // MARK:radial-direct-action — 改用 data-action 直接调闭包内函数，不依赖页面 DOM 存在
  (() => {
    const radial = $('radial');
    const core = $('radial-core');
    const dial = $('radial-dial');
    if (!radial || !core) return;
    let hideTimer = null;
    let pinned = false;
    const isTouchOrNarrow = () => window.matchMedia('(max-width: 520px), (hover: none)').matches;
    // MARK:radial-needs-room — 召集/自动依赖 #room-input 与成员勾选，这两样只在会议室页
    // 渲染时才存在；在总览/任务板等页面直接调用会命中"先说点什么"的早退，看起来像没反应。
    // 这里先切回会议室再执行，让蜂巢在任何页面点下去都有真实结果。
    const withRoom = (fn) => {
      if (tab !== 'room') { captureRoomUi(); tab = 'room'; render(); }
      Promise.resolve().then(() => fn()).catch((err) => setNotice(String(err && err.message || err), true));
    };
    const actions = {
      send: () => withRoom(sendRoom),
      summary: () => summarizeRoom(),
      auto: () => withRoom(autoDiscuss),
      stop: () => stopDiscuss(),
      refresh: () => refresh(false),
    };
    const openRadial = () => {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      radial.classList.add('open');
    };
    const closeRadial = () => {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      pinned = false;
      radial.classList.remove('open');
    };
    radial.addEventListener('mousedown', (e) => { e.preventDefault(); });
    radial.addEventListener('mouseenter', () => { if (!isTouchOrNarrow()) openRadial(); });
    radial.addEventListener('mouseleave', () => {
      if (pinned || isTouchOrNarrow()) return;
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { radial.classList.remove('open'); hideTimer = null; }, 200);
    });
    core.addEventListener('click', (e) => {
      e.stopPropagation();
      if (radial.classList.contains('open') && (pinned || isTouchOrNarrow())) {
        closeRadial();
      } else {
        pinned = isTouchOrNarrow();
        openRadial();
      }
    });
    if (dial) dial.addEventListener('click', (e) => { if (e.target === dial) closeRadial(); });
    // MARK:radial-menu — 直接按 data-action 分发闭包函数，点击任一项后自动收起
    radial.querySelectorAll('[data-action]').forEach((item) => {
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        const action = item.getAttribute('data-action');
        closeRadial();
        const fn = action && actions[action];
        if (fn) fn();
      });
    });
    root.addEventListener('click', (e) => {
      if (radial.classList.contains('open') && !radial.contains(e.target)) closeRadial();
    });
    document.addEventListener('click', (e) => {
      if (radial.classList.contains('open') && !host.contains(e.target)) closeRadial();
    });
  })();
  root.addEventListener('focusout', () => { setTimeout(flushPendingRefresh, 0); });
  $('modal').onclick = (e) => { if (e.target === $('modal')) closeModal(); };
  refresh();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();

/*
 * 修改选择器清单（深色科技风全面重设计）：
 * - 全局与动效：:host, @keyframes breath-a / breath-b / breath-c / panel-in
 * - 外壳与顶底栏：.fab, .panel, .panel.open, .head, .brand, .brand-gem, .brand-stack, .title, .brand-bars, .iconbtn, .tabs, .tab, .tab.active, .tab-more, .body
 * - 通用斜切面板与控件：.card, .item, .grid, .k, .v, .section, .stat-corner, .tier-badge, details.fold, .pill, .board, .lane, .task, .btn, .btn.primary, .btn.danger, input, textarea, select, .modal, .modal .box, .pre, .notice, .riskbox
 * - 会议室三栏布局与六边形成员：.room, .bridge-hud, .hud-left, .hud-right, .hud-online, .hud-dot, .hud-select, .hud-pending, .hud-tier, .bridge-stage, .bridge-left, .rail-k, .members, .hex-member, .hex-badge, .hex-glyph, .hex-name, .bridge-center, .room-log, .msg (+ data-agent 配色), .msg-hd, .msg-tier, .bridge-input-wrap, .room-input
 * - 右侧倾斜 -8° 六边形蜂巢列：.radial, .radial-dial, .radial-sector (.hero / .danger), .hex-rim, .radial-labels (.sym / .lbl), .hero-tag, .hero-tag-txt, .radial-core
 */

(function () {
  'use strict';

  const { runExperiment, STAGES, formatKiB } = window.JoinLab;

const $ = (selector, root = document) => root.querySelector(selector);

const state = {
  config: {
    budgetKiB: Number($('#budgetRange').value),
    skew: document.querySelector('[data-skew].is-selected')?.dataset.skew ?? 'hot',
    injectFaults: $('#faultToggle').checked,
  },
  step: 0,
  playing: false,
  timer: null,
  metric: 'probe',
  ledgerFilter: 'all',
  ledgerLimit: 14,
  model: null,
};

state.model = runExperiment(state.config);

const ICONS = {
  database:
    '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/>',
  hash: '<path d="M4 9h16"/><path d="M4 15h16"/><path d="M10 3 8 21"/><path d="m16 3-2 18"/>',
  broadcast:
    '<path d="M5 12.5a10 10 0 0 1 14 0"/><path d="M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19" r="1"/>',
  join: '<circle cx="7" cy="12" r="3"/><circle cx="17" cy="12" r="3"/><path d="M10 12h4"/>',
  sink: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  shuffle: '<path d="M16 3h5v5"/><path d="M4 20 21 3"/><path d="M21 16v5h-5"/><path d="m15 15 6 6"/><path d="M4 4l5 5"/>',
  fence: '<rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
};

function icon(name) {
  return `<span class="op-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] ?? ICONS.database}</svg></span>`;
}

function op(title, sub = '', visualState = 'pending', extraClass = '', iconName = 'database') {
  const stateClass =
    visualState === 'done' ? 'is-done' : visualState === 'active' ? 'is-active' : '';
  const stateMark = visualState === 'done' ? '✓' : visualState === 'active' ? '●' : '';
  return `
    <div class="op ${stateClass} ${extraClass}">
      <span class="op-state" aria-hidden="true">${stateMark}</span>
      ${icon(iconName)}
      <div class="op-title">${title}</div>
      ${sub ? `<div class="op-sub">${sub}</div>` : ''}
    </div>`;
}

const arrow = '<div class="arrow" aria-hidden="true">→</div>';

function pct(value, max) {
  return `${Math.max(0, Math.min(100, (value / max) * 100))}%`;
}

function outcomeLabel(outcome) {
  return { accepted: '已接受', duplicate: '重复忽略', stale: '迟到拒绝' }[outcome] ?? outcome;
}

function kindLabel(kind) {
  return {
    broadcast: '广播写出',
    redelivery: '消息重投',
    late: '旧 Epoch 迟到',
    partitioned: '分区重算',
  }[kind] ?? kind;
}

function renderKpis() {
  const { model } = state;
  const { memory, reconciliation: r } = model;
  const memoryWidth = memory.actual.bytes / Math.max(memory.actual.bytes, memory.budgetBytes) * 100;
  const strategyValue = model.switched ? 'BHJ→PHJ' : 'BHJ';
  const strategySub = model.switched
    ? `实际 ${memory.actual.kib.toFixed(2)} &gt; ${state.config.budgetKiB} KiB，Epoch 1→2`
    : `${memory.actual.kib.toFixed(2)} ≤ ${state.config.budgetKiB} KiB，无需切换`;

  $('#kpiGrid').innerHTML = `
    <article class="card stat">
      <div class="stat-label">构建端真实占用 / 预算</div>
      <div class="stat-value">${memory.actual.kib.toFixed(2)}<small> / ${state.config.budgetKiB} KiB</small></div>
      <div class="stat-sub ${model.switched ? 'critical-text' : 'good-text'}">
        <strong>${model.switched ? `超 ${formatKiB(memory.overBytes)}` : '预算内'}</strong>
        · 估算 ${memory.estimated.kib.toFixed(2)} KiB
      </div>
      <div class="mini-meter ${model.switched ? 'over' : ''}"><i style="width:${memoryWidth}%"></i></div>
    </article>

    <article class="card stat">
      <div class="stat-label">执行策略 / Epoch</div>
      <div class="stat-value" style="font-size:clamp(20px,1.8vw,27px)">${strategyValue}</div>
      <div class="stat-sub">${strategySub}</div>
    </article>

    <article class="card stat">
      <div class="stat-label">围栏前检查点</div>
      <div class="stat-value">${model.switched ? '2<small> / 8 有效</small>' : '8<small> / 8 提交</small>'}</div>
      <div class="stat-sub">
        ${model.switched ? 'S0/S1 已 ACK；S2 完成未 ACK，S3 部分产出' : '全部源分区收到 ACK'}
      </div>
    </article>

    <article class="card stat">
      <div class="stat-label">规范结果 / Sink 唯一键</div>
      <div class="stat-value">${r.expectedCount.toLocaleString()}<small> / ${r.uniqueCount.toLocaleString()}</small></div>
      <div class="stat-sub ${r.pass ? 'good-text' : 'critical-text'}">
        ${r.pass ? '✓ 集合与 FNV 校验和一致' : '× 核对失败'} · <code>${r.expectedChecksum}</code>
      </div>
    </article>

    <article class="card stat">
      <div class="stat-label">在线防护</div>
      <div class="stat-value">${model.sink.counts.duplicate.toLocaleString()}<small> 重复</small></div>
      <div class="stat-sub">
        <strong class="critical-text">${model.sink.counts.stale}</strong> 条旧 Epoch 迟到拒绝；
        朴素 Sink 会写 <strong>${r.naiveAppendCount.toLocaleString()}</strong> 行
      </div>
    </article>
  `;
}

function renderStageNav() {
  const { step, model } = state;
  $('#stepCount').textContent = `${step + 1}/${STAGES.length}`;
  $('#stageList').innerHTML = STAGES.map((stage, index) => {
    const active = index === step;
    const done = index < step;
    const skipped = !model.switched && (index === 4 || index === 5);
    const classes = [
      'stage-button',
      active ? 'is-active' : '',
      done ? 'is-done' : '',
      skipped ? 'is-skipped' : '',
    ].join(' ');
    const mark = done ? '✓' : skipped ? '–' : String(index + 1);
    const stateText = active ? '查看' : done ? '完成' : skipped ? '跳过' : '待执行';
    return `
      <button class="${classes}" type="button" data-stage="${index}" aria-current="${active ? 'step' : 'false'}">
        <span class="stage-number">${mark}</span>
        <span class="stage-text">
          <strong>${stage.short}</strong>
          <span>${stage.title}</span>
        </span>
        <span class="stage-state">${stateText}</span>
      </button>`;
  }).join('');

  $('#prevBtn').disabled = step === 0;
  $('#nextBtn').disabled = step === STAGES.length - 1;
}

function sourceSplitChips(model) {
  if (!model.switched) {
    return `<div class="split-grid">${Array.from({ length: 8 }, (_, i) => `
      <div class="split-chip good">
        <strong>S${i}</strong><span>ACK 已提交</span>
      </div>`).join('')}</div>`;
  }

  const r = model.reconciliation;
  return `
    <div class="split-grid">
      <div class="split-chip good"><strong>S0</strong><span>ACK · 有效</span></div>
      <div class="split-chip good"><strong>S1</strong><span>ACK · 有效</span></div>
      <div class="split-chip warning"><strong>S2</strong><span>完成未 ACK<br>${r.unackedResultCount} 结果待定</span></div>
      <div class="split-chip serious"><strong>S3</strong><span>部分产出<br>${r.partialEmittedCount}/${r.partialTotalCount}</span></div>
      <div class="split-chip"><strong>S4</strong><span>pending</span></div>
      <div class="split-chip"><strong>S5</strong><span>pending</span></div>
      <div class="split-chip"><strong>S6</strong><span>pending</span></div>
      <div class="split-chip"><strong>S7</strong><span>pending</span></div>
    </div>`;
}

function miniPartitionGrid(model, mode = 'load') {
  const e2Stats = Array.from({ length: 8 }, () => ({ rows: 0, accepted: 0, duplicate: 0 }));
  for (const a of model.attempts.filter((x) => x.epoch === 2)) {
    const stat = e2Stats[a.keyPartition];
    stat.rows += 1;
    if (a.outcome === 'accepted') stat.accepted += 1;
    if (a.outcome === 'duplicate') stat.duplicate += 1;
  }

  return `<div class="partition-mini-grid">${model.profile.partitions.map((p) => {
    const num = mode === 'e2' ? e2Stats[p.index].rows : p.probeRows;
    const desc =
      mode === 'e2'
        ? `新接受 ${e2Stats[p.index].accepted}<br>忽略 ${e2Stats[p.index].duplicate}`
        : `B${p.buildRows} · P${p.probeRows}<br>${p.matches} matches`;
    return `
      <div class="mini-partition ${p.hot ? 'hot' : ''} ${mode === 'e2' ? 'e2' : ''}"
           title="J${p.index}${p.hot ? ' · HOT 热点分区' : ''}">
        <div class="j">J${p.index}${p.hot ? '<span class="hot-tag">HOT</span>' : ''}</div>
        <div class="num">${num}</div>
        <div class="desc">${desc}</div>
      </div>`;
  }).join('')}</div>`;
}

function skeletonForStep(model, step) {
  const m = model.memory;

  if (step === 0) {
    return `
      <div class="flow">
        ${op('Scan 构建端 B', `${model.dataset.build.length} rows · 真实宽行`, 'active', '', 'database')}
        ${arrow}
        ${op('估算 Hash Table', `${m.estimated.kib.toFixed(2)} KiB 估算`, '', '', 'hash')}
        ${arrow}
        ${op('Broadcast Hash Join', '本地广播完整 B', 'active', '', 'broadcast')}
        ${arrow}
        ${op('幂等 Sink', 'result_key 唯一约束', '', '', 'sink')}
      </div>
      <div class="flow" style="margin-top:10px">
        ${op('Scan 探测端 P', `${model.dataset.probe.length} rows · S0–S7`, 'active', '', 'scan')}
        ${arrow}
        ${op('Probe Lookup', '按 key 查询广播哈希表', '', '', 'join')}
      </div>
      <div class="detail-grid">
        <div class="mini-card"><div class="label">Catalog 估算</div><div class="value">${m.estimated.kib.toFixed(2)} KiB</div><div class="hint">96 B/行 + 56 B entry + buckets</div></div>
        <div class="mini-card"><div class="label">内存预算</div><div class="value">${state.config.budgetKiB} KiB</div><div class="hint">估算低于预算，因此先启动广播</div></div>
        <div class="mini-card"><div class="label">输入样例</div><div class="value">${state.config.skew}</div><div class="hint">${model.profile.skewRatio.toFixed(2)}× 峰值/均值探测行倾斜</div></div>
        <div class="mini-card"><div class="label">结果身份</div><div class="value" style="font-family:var(--mono);font-size:14px">B_id::P_id</div><div class="hint">Epoch 不进入逻辑结果键</div></div>
      </div>`;
  }

  if (step === 1) {
    const scaleMax = Math.max(m.actual.bytes, m.budgetBytes) * 1.08;
    return `
      <div class="flow">
        ${op('Scan B', `${model.dataset.build.length} rows`, 'done', '', 'database')}
        ${arrow}
        ${op('插入 Hash Table', `${m.actual.entryBytes / 1024} KiB entry overhead`, 'done', '', 'hash')}
        ${arrow}
        ${op('Bucket Seal', `${m.actual.bucketCapacity} slots · ${formatKiB(m.actual.bucketBytes, 0)}`, 'done', '', 'hash')}
        ${arrow}
        ${op('内存审计点', '协作式检查点', 'active', m.exceeded ? 'epoch-2' : '', 'fence')}
      </div>
      <div class="memory-visual">
        <div class="memory-scale">
          <div class="memory-fill ${m.exceeded ? 'over' : ''}" style="width:${pct(m.actual.bytes, scaleMax)}"></div>
          <div class="budget-line" data-label="预算 ${state.config.budgetKiB} KiB" style="left:${pct(m.budgetBytes, scaleMax)}"></div>
        </div>
        <div class="memory-labels">
          <span>实际构建表：<strong>${formatKiB(m.actual.bytes)}</strong></span>
          <span>初始估算：${formatKiB(m.estimated.bytes)}（偏差 +${(m.estimationError * 100).toFixed(0)}%）</span>
        </div>
      </div>
      <div class="callout ${m.exceeded ? 'warning' : 'good'}">
        <div class="callout-icon">${m.exceeded ? '!' : '✓'}</div>
        <div>
          <h4>${m.exceeded ? '真实占用已越过预算，但切换在调度边界生效' : '构建端在预算内'}</h4>
          <p>${m.exceeded
            ? `实际超支 ${formatKiB(m.overBytes)}。本地流水线可能已经放行部分探测分区，因此下一页复现该竞态。`
            : '广播表可以继续服务全部探测分区；后续分区连接阶段将标记为跳过。'}</p>
        </div>
      </div>`;
  }

  if (step === 2) {
    return `
      <div class="flow">
        ${op('完整 Broadcast Hash Table', formatKiB(m.actual.bytes), 'done', '', 'hash')}
        ${arrow}
        ${op('Probe 源分区', 'S0–S7 调度执行', 'active', '', 'join')}
        ${arrow}
        ${op('输出到幂等 Sink', 'emit ≠ checkpoint ACK', 'active', '', 'sink')}
      </div>
      ${sourceSplitChips(model)}
      <div class="callout warning">
        <div class="callout-icon">!</div>
        <div>
          <h4>关键区别：本地完成、消息发出、持久化 ACK 是三件事</h4>
          <p>只有 S0/S1 已拿到检查点 ACK。S2 虽已完成并发出全部结果，但 ACK 丢失；S3 只发出前缀。直接切换并全量重算会产生重复，直接信任所有 emit 又可能漏数。</p>
        </div>
      </div>`;
  }

  if (step === 3) {
    if (!model.switched) {
      return `
        <div class="callout good">
          <div class="callout-icon">✓</div>
          <div>
            <h4>未触发切换：${formatKiB(m.actual.bytes)} ≤ ${state.config.budgetKiB} KiB</h4>
            <p>保持 Epoch 1 Broadcast Hash Join。没有 Fence、没有 Epoch 2；后续重分区和分区 Join 阶段跳过。</p>
          </div>
        </div>
        <div class="epoch-lanes">
          <div class="epoch-lane e1">
            <div class="lane-head"><span class="lane-title">Epoch 1 · Broadcast Hash Join</span><span class="pill good-pill">8/8 ACK</span></div>
            <div class="lane-nodes">
              <span class="mini-node">B Hash Table</span><span>→</span>
              <span class="mini-node">S0 ✓</span><span class="mini-node">S1 ✓</span>
              <span class="mini-node">S2 ✓</span><span class="mini-node">S3 ✓</span>
              <span class="mini-node">S4–S7 ✓</span><span>→</span>
              <span class="mini-node">Idempotent Sink</span>
            </div>
          </div>
        </div>`;
    }

    return `
      <div class="callout critical">
        <div class="callout-icon">!</div>
        <div>
          <h4>切换原因：BUILD_FOOTPRINT_EXCEEDS_BUDGET</h4>
          <p><strong>${formatKiB(m.actual.bytes)}</strong> 的真实构建端占用 &gt; <strong>${state.config.budgetKiB} KiB</strong> 预算，超支 ${formatKiB(m.overBytes)}；估算仅 ${formatKiB(m.estimated.bytes)}。</p>
        </div>
      </div>
      <div class="epoch-lanes">
        <div class="epoch-lane e1 fenced">
          <div class="lane-head"><span class="lane-title">Epoch 1 · Broadcast 尝试</span><span class="pill critical-pill">FENCED</span></div>
          <div class="lane-nodes">
            <span class="mini-node">B Hash</span><span>→</span>
            <span class="mini-node">S0 ✓ durable</span>
            <span class="mini-node">S1 ✓ durable</span>
            <span class="mini-node">S2 ? unacked</span>
            <span class="mini-node">S3 ◐ partial</span>
            <span class="mini-node critical-text">late E1 × reject</span>
          </div>
        </div>
        <div class="fence-bar">FENCE：sink.fence_epoch = 2 ｜ epoch &lt; 2 的写入 = STALE，拒绝</div>
        <div class="epoch-lane e2">
          <div class="lane-head"><span class="lane-title">Epoch 2 · Partitioned Hash Join</span><span class="pill orange-pill">START</span></div>
          <div class="lane-nodes">
            <span class="mini-node">hash(B)</span><span class="mini-node">hash(P S2–S7)</span><span>→</span>
            <span class="mini-node">J0…J7</span><span>→</span>
            <span class="mini-node">result_key upsert</span>
          </div>
        </div>
      </div>
      <div class="callout info">
        <div class="callout-icon">i</div>
        <div>
          <h4>有效结果边界</h4>
          <p>S0/S1 的 ACK 前缀有效并跳过；S2/S3 以及未运行分区全部进入 E2。此前到达 Sink 的待定副本可被保留，但会由同一个 result_key 与 E2 对账合并。</p>
        </div>
      </div>`;
  }

  if (step === 4) {
    if (!model.switched) {
      return `<div class="callout good"><div class="callout-icon">–</div><div><h4>分区重分区跳过</h4><p>预算未被突破，无需付出 B/P shuffle/repartition 成本。</p></div></div>`;
    }
    const maxBuildKiB = Math.max(...model.profile.partitions.map((p) => p.buildKiB));
    return `
      <div class="flow">
        ${op('全量 Build B', '80 rows', 'done', '', 'database')}
        ${arrow}
        ${op('FNV(key) mod 8', '相同 key 永远进入同一 J', 'active', 'epoch-2', 'hash')}
        ${arrow}
        ${op('J0…J7 Build 侧', '每分区独立哈希表', '', 'epoch-2', 'join')}
      </div>
      <div class="flow" style="margin-top:10px">
        ${op('Probe S2–S7', 'S0/S1 检查点跳过', 'active', 'epoch-2', 'scan')}
        ${arrow}
        ${op('FNV(key) mod 8', '只重算未提交前缀', 'active', 'epoch-2', 'shuffle')}
        ${arrow}
        ${op('J0…J7 Probe 侧', '热点键集中在一个分区', '', 'epoch-2', 'join')}
      </div>
      ${miniPartitionGrid(model, 'load')}
      <div class="callout info">
        <div class="callout-icon">i</div>
        <div><h4>倾斜不会破坏正确性，但会拉长尾部分区</h4><p>HOT 键位于 J${model.profile.hotPartition}；峰值探测行/均值为 ${model.profile.skewRatio.toFixed(2)}×。重分区后最大 Build 哈希表约 <strong>${maxBuildKiB.toFixed(2)} KiB</strong>，低于 ${state.config.budgetKiB} KiB 预算；下方图表可切换到连接匹配数查看输出倾斜。</p></div>
      </div>`;
  }

  if (step === 5) {
    if (!model.switched) {
      return `<div class="callout good"><div class="callout-icon">✓</div><div><h4>Broadcast 输出已完成核对</h4><p>可直接进入最后阶段；账本中仍可查看幂等接受记录。</p></div></div>`;
    }
    return `
      <div class="flow">
        ${op('J_i Build', '分区内 hash table', 'done', 'epoch-2', 'hash')}
        ${arrow}
        ${op('J_i Probe', 'S2–S7 重算', 'done', 'epoch-2', 'join')}
        ${arrow}
        ${op('幂等写入', '重复 result_key 返回 duplicate', 'active', 'epoch-2', 'sink')}
      </div>
      ${miniPartitionGrid(model, 'e2')}
      <div class="callout warning">
        <div class="callout-icon">!</div>
        <div>
          <h4>出现重复计数是预期现象</h4>
          <p>E2 重算 S2 时，会再次写出切换前已发出的结果；S3 前缀也可能重复。稳定 result_key 让这些写入被忽略，而不是追加第二行。</p>
        </div>
      </div>`;
  }

  const r = model.reconciliation;
  return `
    <div class="recon-hero pass">
      <div class="recon-icon" aria-hidden="true">✓</div>
      <div>
        <h3>${r.pass ? 'Exactly-once 核对通过' : '核对失败'}</h3>
        <p>独立参考 Join 的 ${r.expectedCount.toLocaleString()} 个逻辑结果，与 Sink 中 ${r.uniqueCount.toLocaleString()} 个唯一 result_key 完全一致。</p>
      </div>
    </div>
    <div class="detail-grid">
      <div class="mini-card"><div class="label">缺失键</div><div class="value ${r.missing.length ? 'critical-text' : 'good-text'}">${r.missing.length}</div><div class="hint">expected − sink</div></div>
      <div class="mini-card"><div class="label">额外键</div><div class="value ${r.extra.length ? 'critical-text' : 'good-text'}">${r.extra.length}</div><div class="hint">sink − expected</div></div>
      <div class="mini-card"><div class="label">重复写入拦截</div><div class="value warning-text">${model.sink.counts.duplicate}</div><div class="hint">含 E2 对待定前缀的重放</div></div>
      <div class="mini-card"><div class="label">旧 Epoch 拒绝</div><div class="value critical-text">${r.staleCount}</div><div class="hint">fence epoch = ${model.sink.currentEpoch}</div></div>
    </div>
    <div class="checksum-row" style="margin-top:14px">
      <span>expected checksum</span><code>${r.expectedChecksum}</code>
      <span>sink checksum</span><code>${r.sinkChecksum}</code>
    </div>`;
}

function renderStage() {
  const { step, model } = state;
  const stage = STAGES[step];
  $('#stageKicker').textContent = `STAGE ${String(step + 1).padStart(2, '0')} · ${stage.short}`;
  $('#stageTitle').textContent = stage.title;
  $('#stageCaption').textContent = stage.caption;

  const badge = $('#stageStrategy');
  if (!model.switched || step < 3) {
    badge.innerHTML = '<span class="pill blue-pill">EPOCH 1 · BROADCAST</span>';
  } else if (step === 3) {
    badge.innerHTML = '<span class="pill critical-pill">SWITCH + FENCE → EPOCH 2</span>';
  } else {
    badge.innerHTML = '<span class="pill orange-pill">EPOCH 2 · PARTITIONED</span>';
  }

  $('#skeleton').innerHTML = skeletonForStep(model, step);

  const events = model.timeline.filter((event) => event.step <= step);
  $('#eventCount').textContent = `${events.length} events`;
  const icons = { good: '✓', warning: '!', critical: '×', info: 'i' };
  $('#eventLog').innerHTML = events
    .map(
      (event) => `
      <article class="event ${event.tone}">
        <span class="event-icon" aria-hidden="true">${icons[event.tone] ?? 'i'}</span>
        <div>
          <div class="event-title">${event.title}</div>
          ${event.detail ? `<div class="event-detail">${event.detail}</div>` : ''}
        </div>
      </article>`,
    )
    .join('');
  $('#eventLog').scrollTop = $('#eventLog').scrollHeight;
}

function renderPartitions() {
  const { model, metric } = state;
  const { profile } = model;
  const max = metric === 'probe' ? profile.maxProbeRows : profile.maxMatches;

  $('#skewSummary').textContent =
    `HOT → J${profile.hotPartition}；峰值/均值探测行 ${profile.skewRatio.toFixed(2)}×，最大连接匹配 ${profile.maxMatches.toLocaleString()}。`;

  $('#partitionBars').innerHTML = profile.partitions
    .map((p) => {
      const committed = metric === 'probe' ? p.committedProbeRows : p.committedMatches;
      const recompute = metric === 'probe' ? p.recomputeProbeRows : p.recomputeMatches;
      const tooltip = `J${p.index}${p.hot ? ' HOT 热点' : ''}\nBuild ${p.buildRows} 行 / ${p.buildKiB.toFixed(2)} KiB\nProbe ${p.probeRows}（跳过 ${p.committedProbeRows}，重算 ${p.recomputeProbeRows}）\nMatches ${p.matches}（重算 ${p.recomputeMatches}）`;
      const valueText =
        metric === 'probe'
          ? `<strong>${p.probeRows.toLocaleString()}</strong> 探测行 · ${p.matches.toLocaleString()} ⋈`
          : `<strong>${p.matches.toLocaleString()}</strong> 匹配 · ${p.probeRows.toLocaleString()} P 行`;
      return `
        <div class="bar-row" tabindex="0" data-tooltip="${tooltip.replace(/"/g, '&quot;')}">
          <div class="bar-label">J${p.index}${p.hot ? '<span class="hot-tag">HOT</span>' : ''}</div>
          <div class="bar-track" role="img" aria-label="J${p.index} 已提交 ${committed}，重算 ${recompute}">
            ${committed > 0 ? `<div class="bar-segment committed" style="width:${pct(committed, max)}"></div>` : ''}
            ${recompute > 0 ? `<div class="bar-segment recompute" style="width:${pct(recompute, max)}"></div>` : ''}
          </div>
          <div class="bar-value">${valueText}</div>
        </div>`;
    })
    .join('');

  $('#partitionTable').innerHTML = `
    <table class="partition-table">
      <thead><tr><th>分区</th><th>Build</th><th>Build KiB</th><th>Probe</th><th>跳过 P</th><th>重算 P</th><th>Matches</th><th>重算 M</th></tr></thead>
      <tbody>
        ${profile.partitions
          .map(
            (p) => `<tr>
              <td>J${p.index}${p.hot ? ' HOT' : ''}</td>
              <td>${p.buildRows}</td>
              <td>${p.buildKiB.toFixed(2)}</td>
              <td>${p.probeRows}</td>
              <td>${p.committedProbeRows}</td>
              <td>${p.recomputeProbeRows}</td>
              <td>${p.matches}</td>
              <td>${p.recomputeMatches}</td>
            </tr>`,
          )
          .join('')}
      </tbody>
    </table>`;
}

function renderReconciliation() {
  const { reconciliation: r } = state.model;
  const checks = [
    {
      pass: r.missing.length === 0,
      label: '没有缺失结果',
      value: `missing ${r.missing.length}`,
    },
    {
      pass: r.extra.length === 0,
      label: '没有额外结果',
      value: `extra ${r.extra.length}`,
    },
    {
      pass: r.expectedCount === r.uniqueCount,
      label: '计数一致',
      value: `${r.expectedCount} = ${r.uniqueCount}`,
    },
    {
      pass: r.checksumMatch,
      label: '排序键 FNV 校验和一致',
      value: r.checksumMatch ? r.expectedChecksum : 'mismatch',
    },
  ];

  $('#reconciliation').innerHTML = `
    <div class="recon-hero ${r.pass ? 'pass' : 'fail'}">
      <div class="recon-icon" aria-hidden="true">${r.pass ? '✓' : '×'}</div>
      <div>
        <h3>${r.pass ? 'Exact set equality · PASS' : 'RECONCILIATION FAILED'}</h3>
        <p>${r.pass ? '在线唯一约束与离线集合核对共同确认 exactly-once。' : '存在缺失或额外结果，禁止向下游提交。'}</p>
      </div>
    </div>
    <div class="recon-checks">
      ${checks
        .map(
          (check) => `
        <div class="recon-check ${check.pass ? 'pass' : 'fail'}">
          <span class="check-icon" aria-hidden="true">${check.pass ? '✓' : '×'}</span>
          <span>${check.label}</span>
          <strong>${check.value}</strong>
        </div>`,
        )
        .join('')}
      <div class="recon-check pass">
        <span class="check-icon" aria-hidden="true">✓</span>
        <span>稳定键拦截重复 / Epoch fence 拒绝迟到</span>
        <strong>${state.model.sink.counts.duplicate} / ${r.staleCount}</strong>
      </div>
    </div>
    <div class="checksum-row">
      <span>expected</span><code>${r.expectedChecksum}</code>
      <span>sink</span><code>${r.sinkChecksum}</code>
    </div>
    <div class="counterfactual">
      <h4>如果使用无主键、无 Fence 的朴素追加 Sink</h4>
      <p>会物理追加 <strong>${r.naiveAppendCount.toLocaleString()}</strong> 行，而规范结果是
      <strong>${r.expectedCount.toLocaleString()}</strong> 行；多出的
      <strong>${(r.naiveAppendCount - r.expectedCount).toLocaleString()}</strong> 行来自切换前副本、E2 重放、重投和迟到消息。</p>
    </div>`;
}

function renderLedger() {
  const { model, ledgerFilter, ledgerLimit } = state;
  const filtered =
    ledgerFilter === 'all'
      ? model.attempts
      : model.attempts.filter((attempt) => attempt.outcome === ledgerFilter);
  const shown = filtered.slice(0, ledgerLimit);

  $('#ledgerBody').innerHTML = shown
    .map(
      (a) => `
      <tr>
        <td class="result-key">${String(a.sequence).padStart(4, '0')}</td>
        <td>
          <span class="result-mono">${a.resultId}</span>
          <span class="result-key">${a.dedupKey}</span>
        </td>
        <td><span class="pair">${a.buildId} ⋈ ${a.probeId}<br>${a.key} · J${a.keyPartition}</span></td>
        <td><span class="origin">${a.origin}</span></td>
        <td><span class="epoch-tag e${a.epoch}">E${a.epoch}</span></td>
        <td class="kind-cell">${kindLabel(a.kind)}</td>
        <td><span class="outcome-pill ${a.outcome}">${outcomeLabel(a.outcome)}</span></td>
      </tr>`,
    )
    .join('');

  $('#ledgerSummary').textContent =
    `显示 ${shown.length.toLocaleString()} / ${filtered.length.toLocaleString()} 条；全部物理写入 ${model.attempts.length.toLocaleString()}，Sink 唯一结果 ${model.sink.uniqueCount.toLocaleString()}。`;
  $('#ledgerMore').style.display = shown.length < filtered.length ? '' : 'none';
  $('#ledgerMore').disabled = shown.length >= filtered.length;

  document.querySelectorAll('#ledgerFilters [data-filter]').forEach((button) => {
    button.classList.toggle('is-selected', button.dataset.filter === ledgerFilter);
  });
}

function renderAll() {
  renderKpis();
  renderStageNav();
  renderStage();
  renderPartitions();
  renderReconciliation();
  renderLedger();
}

function setStep(nextStep) {
  state.step = Math.max(0, Math.min(STAGES.length - 1, nextStep));
  renderStageNav();
  renderStage();
}

function setPlaying(playing) {
  state.playing = playing;
  if (state.timer) window.clearInterval(state.timer);
  state.timer = null;

  if (playing) {
    if (state.step === STAGES.length - 1) setStep(0);
    state.timer = window.setInterval(() => {
      if (state.step < STAGES.length - 1) {
        setStep(state.step + 1);
      } else {
        setPlaying(false);
      }
    }, 3000);
  }

  $('#runLabel').textContent = playing ? '暂停播放' : state.step === STAGES.length - 1 ? '重新播放' : '自动播放';
  $('#runBtn').querySelector('span[aria-hidden]').textContent = playing ? '❚❚' : '▶';
}

function invalidate() {
  setPlaying(false);
  state.model = runExperiment(state.config);
  state.ledgerLimit = 14;
  renderAll();
}

// Controls
$('#budgetRange').addEventListener('input', (event) => {
  state.config.budgetKiB = Number(event.target.value);
  $('#budgetOutput').textContent = `${state.config.budgetKiB} KiB`;
  invalidate();
});

document.querySelectorAll('[data-skew]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('[data-skew]').forEach((b) => b.classList.remove('is-selected'));
    button.classList.add('is-selected');
    state.config.skew = button.dataset.skew;
    invalidate();
  });
});

$('#faultToggle').addEventListener('change', (event) => {
  state.config.injectFaults = event.target.checked;
  invalidate();
});

$('#runBtn').addEventListener('click', () => setPlaying(!state.playing));
$('#prevBtn').addEventListener('click', () => {
  setPlaying(false);
  setStep(state.step - 1);
  $('#runLabel').textContent = '自动播放';
});
$('#nextBtn').addEventListener('click', () => {
  setPlaying(false);
  setStep(state.step + 1);
  $('#runLabel').textContent = state.step === STAGES.length - 1 ? '重新播放' : '自动播放';
});
$('#resetBtn').addEventListener('click', () => {
  setPlaying(false);
  setStep(0);
  $('#runLabel').textContent = '自动播放';
});

$('#stageList').addEventListener('click', (event) => {
  const button = event.target.closest('[data-stage]');
  if (!button) return;
  setPlaying(false);
  setStep(Number(button.dataset.stage));
  $('#runLabel').textContent = state.step === STAGES.length - 1 ? '重新播放' : '自动播放';
});

document.querySelectorAll('[data-metric]').forEach((button) => {
  button.addEventListener('click', () => {
    state.metric = button.dataset.metric;
    document.querySelectorAll('[data-metric]').forEach((b) => b.classList.toggle('is-selected', b === button));
    renderPartitions();
  });
});

$('#ledgerFilters').addEventListener('click', (event) => {
  const button = event.target.closest('[data-filter]');
  if (!button) return;
  state.ledgerFilter = button.dataset.filter;
  state.ledgerLimit = 14;
  renderLedger();
});

$('#ledgerMore').addEventListener('click', () => {
  state.ledgerLimit += 30;
  renderLedger();
});

// Theme
function syncThemeButton() {
  const theme = document.documentElement.dataset.theme;
  $('#themeLabel').textContent = theme === 'dark' ? '浅色' : '深色';
}
$('#themeToggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('join-lab-theme', next);
  syncThemeButton();
});
syncThemeButton();

// Tooltip for partition bars.
const tooltip = $('#tooltip');
function tooltipTarget(event) {
  return event.target.closest?.('[data-tooltip]');
}
document.addEventListener('pointerover', (event) => {
  const target = tooltipTarget(event);
  if (!target) return;
  tooltip.textContent = target.dataset.tooltip;
  tooltip.setAttribute('aria-hidden', 'false');
});
document.addEventListener('pointermove', (event) => {
  if (tooltip.getAttribute('aria-hidden') !== 'false') return;
  const pad = 14;
  const rect = tooltip.getBoundingClientRect();
  let x = event.clientX + pad;
  let y = event.clientY + pad;
  if (x + rect.width > window.innerWidth - 8) x = event.clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 8) y = event.clientY - rect.height - pad;
  tooltip.style.left = `${Math.max(8, x)}px`;
  tooltip.style.top = `${Math.max(8, y)}px`;
});
document.addEventListener('pointerout', (event) => {
  const target = tooltipTarget(event);
  if (!target) return;
  if (event.relatedTarget && target.contains(event.relatedTarget)) return;
  tooltip.setAttribute('aria-hidden', 'true');
});

// Keyboard support for tooltip bars.
document.addEventListener('focusin', (event) => {
  const target = tooltipTarget(event);
  if (!target) return;
  tooltip.textContent = target.dataset.tooltip;
  const rect = target.getBoundingClientRect();
  tooltip.style.left = `${Math.max(8, rect.left)}px`;
  tooltip.style.top = `${Math.max(8, rect.bottom + 8)}px`;
  tooltip.setAttribute('aria-hidden', 'false');
});
document.addEventListener('focusout', () => tooltip.setAttribute('aria-hidden', 'true'));

renderAll();
})();

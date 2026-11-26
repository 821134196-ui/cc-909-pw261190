// Framework-free simulation engine for adaptive broadcast -> partitioned join.
// It is isomorphic ESM: imported by the page and by Node's test runner.

const PARTITION_COUNT = 8;
const SOURCE_SPLIT_COUNT = 8;

const CHECKPOINT_POLICY = Object.freeze({
  // Acknowledged before the fence: durable and safe to reuse/skip.
  durableSplits: [0, 1],
  // Finished locally, but its completion/ack is ambiguous at switch time.
  completedUnackedSplit: 2,
  // Still running; only a prefix of its output may have reached the sink.
  partialSplit: 3,
});

const BUILD_PAYLOAD_BYTES = 160;
const BUILD_WIDTH_STEP = 12;
const BUILD_ENTRY_OVERHEAD = 56;
const ESTIMATED_PAYLOAD_BYTES = 96;
const BUCKET_BYTES = 8;

/** Deterministic 32-bit FNV-1a. Also gives stable cross-run checksums. */
function fnv1a(input) {
  const text = String(input);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function keyPartition(key, partitionCount = PARTITION_COUNT) {
  return fnv1a(`join-partition:${key}`) % partitionCount;
}

function checksumKeys(keys) {
  const sorted = [...keys].sort();
  let hash = 0x811c9dc5;
  for (const key of sorted) {
    hash ^= fnv1a(key);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function formatKiB(bytes, digits = 2) {
  return `${(bytes / 1024).toFixed(digits)} KiB`;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextPowerOfTwo(value) {
  return 2 ** Math.ceil(Math.log2(Math.max(1, value)));
}

/**
 * Build a small deterministic star-join sample.
 * skew: balanced | hot | extreme
 */
function makeDataset(options = {}) {
  const skew = options.skew ?? 'hot';
  const seed = options.seed ?? 0x2611909;
  const random = mulberry32(seed);

  const ordinaryKeys = Array.from({ length: 12 }, (_, i) =>
    `K${String(i + 1).padStart(2, '0')}`,
  );
  const hotKey = 'HOT';
  const buildCount = 80;
  const probeCount = 160;

  const hotBuildRows = skew === 'balanced' ? 6 : skew === 'extreme' ? 16 : 8;
  const hotProbeProbability =
    skew === 'balanced' ? 1 / 13 : skew === 'extreme' ? 0.68 : 0.45;

  const build = [];
  for (let i = 0; i < buildCount; i += 1) {
    let key;
    if (skew === 'balanced') {
      key = [hotKey, ...ordinaryKeys][i % 13];
    } else if (i < hotBuildRows) {
      key = hotKey;
    } else {
      key = ordinaryKeys[Math.floor(random() * ordinaryKeys.length)];
    }

    build.push({
      id: `B${String(i + 1).padStart(3, '0')}`,
      key,
      bytes: BUILD_PAYLOAD_BYTES + (i % 5) * BUILD_WIDTH_STEP,
    });
  }

  const probe = [];
  for (let i = 0; i < probeCount; i += 1) {
    const useHot = random() < hotProbeProbability;
    const key = useHot
      ? hotKey
      : ordinaryKeys[Math.floor(random() * ordinaryKeys.length)];

    probe.push({
      id: `P${String(i + 1).padStart(3, '0')}`,
      key,
      sourceSplit: i % SOURCE_SPLIT_COUNT,
      bytes: 72 + (i % 4) * 8,
    });
  }

  return {
    skew,
    partitionCount: PARTITION_COUNT,
    sourceSplitCount: SOURCE_SPLIT_COUNT,
    build,
    probe,
  };
}

function footprint(datasetOrRows, { estimated = false } = {}) {
  const rows = Array.isArray(datasetOrRows)
    ? datasetOrRows
    : datasetOrRows.build;
  const payloadBytes = estimated
    ? rows.length * ESTIMATED_PAYLOAD_BYTES
    : rows.reduce((sum, row) => sum + row.bytes, 0);
  const entryBytes = rows.length * BUILD_ENTRY_OVERHEAD;
  const bucketCapacity = nextPowerOfTwo(
    Math.max(16, Math.ceil(rows.length * 1.25)),
  );
  const bucketBytes = bucketCapacity * BUCKET_BYTES;
  const bytes = payloadBytes + entryBytes + bucketBytes;

  return {
    bytes,
    kib: bytes / 1024,
    payloadBytes,
    entryBytes,
    bucketBytes,
    bucketCapacity,
  };
}

function memoryReport(dataset, budgetKiB) {
  const estimated = footprint(dataset, { estimated: true });
  const actual = footprint(dataset);
  const budgetBytes = Math.round(budgetKiB * 1024);
  return {
    budgetKiB,
    budgetBytes,
    estimated,
    actual,
    initialChoice: estimated.bytes <= budgetBytes ? 'broadcast' : 'partitioned',
    exceeded: actual.bytes > budgetBytes,
    overBytes: Math.max(0, actual.bytes - budgetBytes),
    utilization: actual.bytes / budgetBytes,
    estimationError: actual.bytes / estimated.bytes - 1,
  };
}

/** Independent canonical inner join used as the reconciliation oracle. */
function joinReference(dataset) {
  const buildByKey = new Map();
  for (const row of dataset.build) {
    if (!buildByKey.has(row.key)) buildByKey.set(row.key, []);
    buildByKey.get(row.key).push(row);
  }

  const rows = [];
  for (const probeRow of dataset.probe) {
    const matches = buildByKey.get(probeRow.key) ?? [];
    for (const buildRow of matches) {
      const dedupKey = `${buildRow.id}::${probeRow.id}`;
      rows.push({
        dedupKey,
        resultId: `R-${fnv1a(dedupKey).toString(16).padStart(8, '0')}`,
        buildId: buildRow.id,
        probeId: probeRow.id,
        key: probeRow.key,
        sourceSplit: probeRow.sourceSplit,
        keyPartition: keyPartition(probeRow.key, dataset.partitionCount),
      });
    }
  }

  const byId = new Map(rows.map((row) => [row.dedupKey, row]));
  return {
    rows,
    byId,
    count: rows.length,
    checksum: checksumKeys(rows.map((row) => row.dedupKey)),
  };
}

function partitionProfile(dataset, referenceRows) {
  const partitions = Array.from(
    { length: dataset.partitionCount },
    (_, index) => ({
      index,
      buildRows: 0,
      probeRows: 0,
      committedProbeRows: 0,
      recomputeProbeRows: 0,
      matches: 0,
      committedMatches: 0,
      recomputeMatches: 0,
      buildBytes: 0,
      hotKeys: new Set(),
    }),
  );

  for (const row of dataset.build) {
    const p = partitions[keyPartition(row.key, dataset.partitionCount)];
    p.buildRows += 1;
    p.buildBytes += row.bytes + BUILD_ENTRY_OVERHEAD;
    if (row.key === 'HOT') p.hotKeys.add(row.key);
  }

  for (const row of dataset.probe) {
    const p = partitions[keyPartition(row.key, dataset.partitionCount)];
    p.probeRows += 1;
    if (row.sourceSplit < CHECKPOINT_POLICY.durableSplits.length) {
      p.committedProbeRows += 1;
    } else {
      p.recomputeProbeRows += 1;
    }
    if (row.key === 'HOT') p.hotKeys.add(row.key);
  }

  for (const row of referenceRows) {
    const p = partitions[row.keyPartition];
    p.matches += 1;
    if (row.sourceSplit < CHECKPOINT_POLICY.durableSplits.length) {
      p.committedMatches += 1;
    } else {
      p.recomputeMatches += 1;
    }
  }

  for (const p of partitions) {
    const bucketCapacity = nextPowerOfTwo(
      Math.max(16, Math.ceil(p.buildRows * 1.25)),
    );
    p.buildBytes += bucketCapacity * BUCKET_BYTES;
    p.buildKiB = p.buildBytes / 1024;
    p.loadScore = p.probeRows + p.matches * 0.08;
    p.hot = p.hotKeys.has('HOT');
    delete p.hotKeys;
  }

  const maxProbeRows = Math.max(...partitions.map((p) => p.probeRows));
  const avgProbeRows =
    partitions.reduce((sum, p) => sum + p.probeRows, 0) / partitions.length;
  const maxMatches = Math.max(...partitions.map((p) => p.matches));

  return {
    partitions,
    maxProbeRows,
    maxMatches,
    hotPartition: keyPartition('HOT', dataset.partitionCount),
    skewRatio: maxProbeRows / avgProbeRows,
  };
}

function createIdempotentSink() {
  return {
    currentEpoch: 1,
    seen: new Map(),
    counts: {
      accepted: 0,
      duplicate: 0,
      stale: 0,
      acceptedEpoch1: 0,
      acceptedEpoch2: 0,
    },
  };
}

function writeSink(sink, record) {
  if (record.epoch < sink.currentEpoch) {
    sink.counts.stale += 1;
    return 'stale';
  }

  if (sink.seen.has(record.dedupKey)) {
    sink.counts.duplicate += 1;
    return 'duplicate';
  }

  sink.seen.set(record.dedupKey, {
    ...record,
    firstEpoch: record.epoch,
  });
  sink.counts.accepted += 1;
  if (record.epoch === 1) sink.counts.acceptedEpoch1 += 1;
  if (record.epoch === 2) sink.counts.acceptedEpoch2 += 1;
  return 'accepted';
}

/**
 * Execute the deterministic experiment. The page reveals the returned
 * timeline/attempts stage by stage; tests can assert on the final result.
 */
function runExperiment(inputConfig = {}) {
  const config = {
    budgetKiB: 16,
    skew: 'hot',
    injectFaults: true,
    ...inputConfig,
  };

  const dataset = makeDataset({ skew: config.skew });
  const reference = joinReference(dataset);
  const memory = memoryReport(dataset, config.budgetKiB);
  const profile = partitionProfile(dataset, reference.rows);
  const switched = memory.exceeded;

  const sink = createIdempotentSink();
  const timeline = [];
  const attempts = [];
  let attemptSequence = 0;

  function addEvent(step, tone, title, detail = '') {
    timeline.push({
      sequence: timeline.length,
      step,
      tone,
      title,
      detail,
    });
  }

  function writeResult(result, options) {
    const attempt = {
      sequence: attemptSequence++,
      step: options.step,
      epoch: options.epoch,
      kind: options.kind,
      origin: options.origin,
      dedupKey: result.dedupKey,
      resultId: result.resultId,
      buildId: result.buildId,
      probeId: result.probeId,
      key: result.key,
      sourceSplit: result.sourceSplit,
      keyPartition: result.keyPartition,
      outcome: 'pending',
    };
    attempt.outcome = writeSink(sink, attempt);
    attempts.push(attempt);
    return attempt;
  }

  const bySplit = Array.from({ length: SOURCE_SPLIT_COUNT }, () => []);
  for (const row of reference.rows) bySplit[row.sourceSplit].push(row);

  // Stage 0: optimistic planning from stale/catalog estimates.
  addEvent(
    0,
    'info',
    `估算构建端 ${formatKiB(memory.estimated.bytes)}，选择广播 Hash Join`,
    `规划预算 ${config.budgetKiB} KiB；估算载荷按 ${ESTIMATED_PAYLOAD_BYTES} B/行计算。`,
  );

  // Stage 1: actual build footprint is known only after wide rows/buckets seal.
  addEvent(
    1,
    memory.exceeded ? 'warning' : 'good',
    `构建完成，实际占用 ${formatKiB(memory.actual.bytes)}`,
    memory.exceeded
      ? `已超过 ${config.budgetKiB} KiB 预算，但采用协作式检查点，判定在当前探测批次边界生效。`
      : `未超过 ${config.budgetKiB} KiB 预算，广播连接可完整运行。`,
  );

  const durableResultCount = CHECKPOINT_POLICY.durableSplits.reduce(
    (sum, split) => sum + bySplit[split].length,
    0,
  );

  let partialEmittedCount = 0;
  const partialSplit = CHECKPOINT_POLICY.partialSplit;
  const partialRows = dataset.probe.filter(
    (row) => row.sourceSplit === partialSplit,
  );
  const partialCut = Math.max(1, Math.ceil(partialRows.length * 0.45));
  const partialEmittedProbeIds = new Set(
    partialRows.slice(0, partialCut).map((row) => row.id),
  );

  if (!switched) {
    // No switch: every source split runs in epoch 1.
    for (let split = 0; split < SOURCE_SPLIT_COUNT; split += 1) {
      for (const result of bySplit[split]) {
        writeResult(result, {
          step: 2,
          epoch: 1,
          kind: 'broadcast',
          origin: `E1/S${split}`,
        });
      }
      addEvent(
        2,
        'good',
        `源分区 S${split} 完成并提交检查点`,
        `${bySplit[split].length} 条连接结果写入幂等 Sink。`,
      );
    }

    if (config.injectFaults) {
      const victims = attempts
        .filter((a) => a.outcome === 'accepted')
        .slice(12, 16);
      for (const victim of victims) {
        const result = reference.byId.get(victim.dedupKey);
        writeResult(result, {
          step: 2,
          epoch: 1,
          kind: 'redelivery',
          origin: 'E1/redeliver',
        });
      }
      addEvent(
        2,
        'warning',
        '消息总线重投 4 条广播结果',
        '稳定 result_key 命中唯一约束，重复写入被忽略。',
      );
    }

    addEvent(
      3,
      'good',
      `无需切换：${formatKiB(memory.actual.bytes)} ≤ ${config.budgetKiB} KiB`,
      'Epoch 1 保持有效；分区重分区与 Epoch 2 阶段跳过。',
    );
  } else {
    // Stage 2: the race. Some splits are durably checkpointed, one is complete
    // but unacked, and another has only a prefix of output in flight.
    for (const split of CHECKPOINT_POLICY.durableSplits) {
      for (const result of bySplit[split]) {
        writeResult(result, {
          step: 2,
          epoch: 1,
          kind: 'broadcast',
          origin: `E1/S${split}`,
        });
      }
      addEvent(
        2,
        'good',
        `S${split} 收到 ACK，检查点 cp-${split} 已提交`,
        `${bySplit[split].length} 条结果属于围栏前持久化前缀，切换后跳过。`,
      );
    }

    const unackedSplit = CHECKPOINT_POLICY.completedUnackedSplit;
    for (const result of bySplit[unackedSplit]) {
      writeResult(result, {
        step: 2,
        epoch: 1,
        kind: 'broadcast',
        origin: `E1/S${unackedSplit}`,
      });
    }
    addEvent(
      2,
      'warning',
      `S${unackedSplit} 本地执行完成，${bySplit[unackedSplit].length} 条结果已发出但 ACK 丢失`,
      '“执行完成”不等于“输出已提交”；这些结果只能视为待定，不能作为可信前缀。',
    );

    for (const result of bySplit[partialSplit]) {
      if (partialEmittedProbeIds.has(result.probeId)) {
        partialEmittedCount += 1;
        writeResult(result, {
          step: 2,
          epoch: 1,
          kind: 'broadcast',
          origin: `E1/S${partialSplit}`,
        });
      }
    }
    addEvent(
      2,
      'warning',
      `S${partialSplit} 仍在运行，已产出 ${partialEmittedCount}/${bySplit[partialSplit].length} 条匹配`,
      '围栏可能在任意两条输出之间到达，因此必须按结果键幂等重放。',
    );

    if (config.injectFaults) {
      const victims = attempts
        .filter((a) => a.origin === `E1/S${unackedSplit}` && a.outcome === 'accepted')
        .slice(4, 8);
      for (const victim of victims) {
        writeResult(reference.byId.get(victim.dedupKey), {
          step: 2,
          epoch: 1,
          kind: 'redelivery',
          origin: 'E1/redeliver',
        });
      }
      addEvent(
        2,
        'critical',
        '切换前发生 4 条同 Epoch 重复投递',
        '这些写入被唯一键拦截；即使重试，也不会形成第二行。',
      );
    }

    // Stage 3: budget decision and fence.
    addEvent(
      3,
      'critical',
      `切换原因：实际构建端 ${formatKiB(memory.actual.bytes)} > 预算 ${config.budgetKiB} KiB`,
      `估算仅 ${formatKiB(memory.estimated.bytes)}，实际偏差 +${(
        memory.estimationError * 100
      ).toFixed(0)}%；超支 ${formatKiB(memory.overBytes)}。`,
    );

    sink.currentEpoch = 2;
    addEvent(
      3,
      'info',
      '提交 Fence：Epoch 1 广播尝试全部失效，新写入必须使用 Epoch 2',
      `有效检查点前缀仅包含 S${CHECKPOINT_POLICY.durableSplits.join('、S')}；S${unackedSplit} 与 S${partialSplit} 起全部重算。`,
    );

    if (config.injectFaults) {
      const lateCandidates = bySplit[partialSplit].filter(
        (result) => !partialEmittedProbeIds.has(result.probeId),
      );
      for (const result of lateCandidates.slice(0, 3)) {
        writeResult(result, {
          step: 3,
          epoch: 1,
          kind: 'late',
          origin: 'E1/late',
        });
      }
      addEvent(
        3,
        'critical',
        '3 条 Epoch 1 迟到输出到达 Sink',
        `Sink 当前只接受 Epoch ≥ 2，因此 ${sink.counts.stale} 条旧 Epoch 消息被 fence 拒绝。`,
      );
    }

    // Stage 4: repartition all build rows and only the uncommitted probe prefix.
    addEvent(
      4,
      'info',
      `按 join key 的 FNV 哈希重分区为 ${PARTITION_COUNT} 个分区`,
      `构建端全量重分区；探测端只处理 S${unackedSplit}–S7，S${CHECKPOINT_POLICY.durableSplits.join(
        '、S',
      )} 由检查点覆盖。`,
    );

    // Stage 5: partitioned join. Stable keys make tentative E1 copies harmless.
    for (const partition of profile.partitions) {
      const rows = reference.rows.filter(
        (row) =>
          row.keyPartition === partition.index &&
          row.sourceSplit >= CHECKPOINT_POLICY.durableSplits.length,
      );

      let accepted = 0;
      let duplicate = 0;
      for (const result of rows) {
        const attempt = writeResult(result, {
          step: 5,
          epoch: 2,
          kind: 'partitioned',
          origin: `E2/J${partition.index}`,
        });
        if (attempt.outcome === 'accepted') accepted += 1;
        if (attempt.outcome === 'duplicate') duplicate += 1;
      }

      addEvent(
        5,
        duplicate > 0 ? 'warning' : 'good',
        `J${partition.index} 完成：重算 ${rows.length}，新接受 ${accepted}，幂等忽略 ${duplicate}`,
        partition.hot
          ? `热点键所在分区，峰值 ${partition.probeRows} 探测行 / ${partition.matches} 匹配。`
          : '',
      );
    }
  }

  // Stage 6: exact reconciliation against the canonical multiset.
  const sinkKeys = [...sink.seen.keys()];
  const sinkChecksum = checksumKeys(sinkKeys);
  const missing = reference.rows
    .filter((row) => !sink.seen.has(row.dedupKey))
    .map((row) => row.dedupKey);
  const extra = sinkKeys.filter((key) => !reference.byId.has(key));
  const checksumMatch = sinkChecksum === reference.checksum;
  const pass =
    missing.length === 0 && extra.length === 0 && sinkKeys.length === reference.count;

  addEvent(
    6,
    pass ? 'good' : 'critical',
    pass
      ? `核对通过：${reference.count} 个规范结果，计数与 FNV 校验和一致`
      : `核对失败：missing=${missing.length}, extra=${extra.length}`,
    checksumMatch
      ? `checksum ${reference.checksum} == ${sinkChecksum}`
      : `checksum ${reference.checksum} != ${sinkChecksum}`,
  );

  const epoch2Rows = reference.rows.filter(
    (row) => row.sourceSplit >= CHECKPOINT_POLICY.durableSplits.length,
  );

  return {
    config,
    dataset,
    reference,
    memory,
    profile,
    switched,
    timeline,
    attempts,
    sink: {
      currentEpoch: sink.currentEpoch,
      uniqueCount: sink.seen.size,
      checksum: sinkChecksum,
      counts: { ...sink.counts },
      records: [...sink.seen.values()],
    },
    reconciliation: {
      pass,
      missing,
      extra,
      checksumMatch,
      expectedCount: reference.count,
      uniqueCount: sink.seen.size,
      expectedChecksum: reference.checksum,
      sinkChecksum,
      naiveAppendCount: attempts.length,
      preventedWrites: attempts.length - sink.seen.size,
      durableResultCount,
      unackedResultCount: bySplit[CHECKPOINT_POLICY.completedUnackedSplit].length,
      partialEmittedCount,
      partialTotalCount: bySplit[partialSplit].length,
      recomputeResultCount: epoch2Rows.length,
      epoch2DuplicateCount: attempts.filter(
        (a) => a.epoch === 2 && a.outcome === 'duplicate',
      ).length,
      networkDuplicateCount: attempts.filter(
        (a) => a.kind === 'redelivery' && a.outcome === 'duplicate',
      ).length,
      staleCount: sink.counts.stale,
    },
    stages: STAGES,
  };
}

const STAGES = Object.freeze([
  {
    id: 'plan',
    short: '规划',
    title: '逻辑规划：广播 Hash Join',
    caption: '先用估算统计选择本地广播连接。',
  },
  {
    id: 'build',
    short: '构建',
    title: '构建端入账与内存计量',
    caption: '扫描构建端、建立哈希表并计算真实占用。',
  },
  {
    id: 'race',
    short: '竞态产出',
    title: '广播探测：完成分区与早期产出',
    caption: '展示已 ACK、完成未 ACK、部分产出三种状态。',
  },
  {
    id: 'switch',
    short: '切换围栏',
    title: '超预算判定与 Epoch 围栏',
    caption: '给出切换原因、有效前缀和旧 Epoch 处置规则。',
  },
  {
    id: 'repartition',
    short: '重分区',
    title: '按 Key 重分区剩余输入',
    caption: '构建端全量哈希分区，探测端只重算未提交前缀。',
  },
  {
    id: 'join',
    short: '分区连接',
    title: '分区 Hash Join 与幂等写入',
    caption: '热点分区倾斜可见，重复结果被稳定键拦截。',
  },
  {
    id: 'reconcile',
    short: '核对',
    title: '集合核对与校验和',
    caption: '与独立规范连接比较键集合、行数和校验和。',
  },
]);

const JoinLab = Object.freeze({
  PARTITION_COUNT,
  SOURCE_SPLIT_COUNT,
  CHECKPOINT_POLICY,
  fnv1a,
  keyPartition,
  checksumKeys,
  formatKiB,
  makeDataset,
  footprint,
  memoryReport,
  joinReference,
  partitionProfile,
  runExperiment,
  STAGES,
});

// Classic <script> and file:// support: expose the engine as a global.
if (typeof globalThis !== 'undefined') {
  globalThis.JoinLab = JoinLab;
}
// CommonJS/test harness support when this file is loaded as CJS.
if (typeof module === 'object' && module.exports) {
  module.exports = JoinLab;
}

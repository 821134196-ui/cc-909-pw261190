import test from 'node:test';
import assert from 'node:assert/strict';

import '../src/engine.js';

const {
  runExperiment,
  makeDataset,
  joinReference,
  memoryReport,
  PARTITION_COUNT,
} = globalThis.JoinLab;

test('dataset is deterministic and reference join is non-empty', () => {
  const a = makeDataset({ skew: 'hot' });
  const b = makeDataset({ skew: 'hot' });
  assert.deepEqual(a, b);

  const expected = joinReference(a);
  assert.ok(expected.count > 500);
  assert.equal(expected.byId.size, expected.count);
  assert.match(expected.checksum, /^[0-9a-f]{8}$/);
});

test('skew sample has a more concentrated probe distribution than balanced', () => {
  const balanced = runExperiment({ skew: 'balanced', budgetKiB: 16 });
  const hot = runExperiment({ skew: 'extreme', budgetKiB: 16 });

  assert.ok(hot.profile.skewRatio > balanced.profile.skewRatio);
  assert.ok(hot.profile.partitions[hot.profile.hotPartition].probeRows > 50);
});

test('default budget triggers switch and exact reconciliation', () => {
  const model = runExperiment({ budgetKiB: 16, skew: 'hot' });

  assert.equal(model.switched, true);
  assert.equal(model.sink.currentEpoch, 2);
  assert.equal(model.reconciliation.pass, true);
  assert.equal(model.reconciliation.missing.length, 0);
  assert.equal(model.reconciliation.extra.length, 0);
  assert.equal(model.sink.uniqueCount, model.reference.count);
  assert.equal(model.sink.checksum, model.reference.checksum);
});

test('fence rejects late epoch-one writes and unique key suppresses duplicates', () => {
  const model = runExperiment({
    budgetKiB: 16,
    skew: 'hot',
    injectFaults: true,
  });

  assert.ok(model.reconciliation.staleCount >= 3);
  assert.ok(model.reconciliation.networkDuplicateCount >= 4);
  assert.ok(model.reconciliation.epoch2DuplicateCount > 0);
  assert.ok(model.sink.counts.duplicate > 0);
  assert.ok(model.reconciliation.naiveAppendCount > model.reference.count);

  const late = model.attempts.filter((a) => a.kind === 'late');
  assert.ok(late.every((a) => a.outcome === 'stale'));
});

test('committed prefix is valid and is not recomputed in epoch two', () => {
  const model = runExperiment({ budgetKiB: 16, skew: 'hot' });
  const epoch2Origins = new Set(
    model.attempts.filter((a) => a.epoch === 2).map((a) => a.sourceSplit),
  );

  assert.deepEqual([...epoch2Origins].sort(), [2, 3, 4, 5, 6, 7]);
  assert.ok(model.reconciliation.durableResultCount > 0);
  assert.ok(model.reconciliation.recomputeResultCount > 0);
});

test('disabling injected network faults still reconciles', () => {
  const model = runExperiment({
    budgetKiB: 16,
    skew: 'hot',
    injectFaults: false,
  });

  assert.equal(model.reconciliation.pass, true);
  assert.equal(model.reconciliation.staleCount, 0);
  assert.equal(model.reconciliation.networkDuplicateCount, 0);
  // The ambiguous completed-unacked partition is still replayed by epoch two.
  assert.ok(model.reconciliation.epoch2DuplicateCount > 0);
});

test('high budget keeps broadcast and still reconciles', () => {
  const model = runExperiment({ budgetKiB: 24, skew: 'balanced' });
  const memory = memoryReport(makeDataset({ skew: 'balanced' }), 24);

  assert.equal(memory.exceeded, false);
  assert.equal(model.switched, false);
  assert.equal(model.sink.currentEpoch, 1);
  assert.equal(model.reconciliation.pass, true);
  assert.equal(model.attempts.some((a) => a.epoch === 2), false);
});

test('partition profile always has the configured partition count', () => {
  const model = runExperiment({ budgetKiB: 16 });
  assert.equal(model.profile.partitions.length, PARTITION_COUNT);
});

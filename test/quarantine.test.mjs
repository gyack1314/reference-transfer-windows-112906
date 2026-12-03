import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScenarioSync, normalizeScenario } from '../src/scenario.mjs';
import { CalibrationManager, replayScenario } from '../src/engine.mjs';
import { buildFullReport, runVariant } from '../src/report.mjs';

const caseUrl = new URL('../inputs/case.json', import.meta.url);

test('外来试读代次不符 => 隔离 B/R 段，A 旧区间与 B/Q 仍可独立查询', () => {
  const scenario = loadScenarioSync(caseUrl);
  const manager = replayScenario(scenario);
  const read = manager.trialRead({
    station: 'B', ref: 'R', tick: 6, generation: 2, source: 'control.foreignReading',
  });
  assert.equal(read.generationMismatch, true);
  assert.equal(read.reportedGeneration, 2);
  assert.equal(read.registeredGeneration, 3);
  assert.equal(manager.quarantine.length, 1);
  const q = manager.quarantine[0];
  assert.equal(q.ref, 'R');
  assert.equal(q.station, 'B');
  assert.equal(q.fromTick, 5); // B 段 accept@5
  assert.equal(q.toTick, 8);   // 记录/视野末端

  // 隔离后可出具清单：A/R@1 与 B/Q@6 保留；B/R 从未成资格
  const issuable = manager.issuableQualifications().map((x) => `${x.station}/${x.ref}@${x.actualTime}`).sort();
  assert.deepEqual(issuable, ['A/R@1', 'B/Q@6']);

  // A 的历史查询仍返回原记录
  const a = manager.lookup('A');
  assert.equal(a.records.length, 1);
  assert.equal(a.records[0].ref, 'R');
  assert.equal(a.records[0].actualTime, 1);
  assert.equal(a.records[0].status, 'issued');

  // 证据按段独立分组：A 段证据未隔离，B/R 段被隔离，Q 证据在 B 但属另一参考器
  const evidence = manager.queryEvidence();
  const bRSeg = evidence.find((g) => g.ref === 'R' && g.station === 'B');
  assert.ok(bRSeg.quarantined);
  assert.equal(bRSeg.quarantine.reason, 'REFERENCE_GENERATION_CHANGE_MIDWAY');
  const aSeg = evidence.find((g) => g.ref === 'R' && g.station === 'A');
  assert.ok(!aSeg.quarantined);
});

test('试读代次一致时不产生隔离', () => {
  const manager = replayScenario(loadScenarioSync(caseUrl));
  const read = manager.trialRead({ station: 'B', ref: 'R', tick: 6, generation: 3 });
  assert.equal(read.generationMismatch, false);
  assert.equal(manager.quarantine.length, 0);
});

test('隔离段内的新 sample 会被 QUARANTINED_SEGMENT 拦截', () => {
  const manager = replayScenario(loadScenarioSync(caseUrl));
  manager.trialRead({ station: 'B', ref: 'R', tick: 6, generation: 2 });
  const s = manager.sample({ station: 'B', ref: 'R', tick: 7 });
  assert.ok(s.assessment.reasons.some((r) => r.code === 'QUARANTINED_SEGMENT'));
});

test('shaded 反事实下 B/R@6 计量上可出证；叠加外来试读后必须被隔离阻止', () => {
  const report = buildFullReport(loadScenarioSync(caseUrl));
  const shaded = report.controls.shaded;
  const bR = shaded.qualifications.find((q) => q.station === 'B' && q.ref === 'R');
  assert.ok(bR, '全阴凉时 B/R 应可出具');
  assert.equal(bR.uncertainty, 1);
  assert.equal(bR.tolerance, 2);

  const combo = report.controls.shadedForeign;
  assert.equal(combo.bRSampleBeforeTrial.ok, true);
  assert.equal(combo.bRSampleBeforeTrial.uncertainty, 1);
  assert.equal(combo.mismatchDetected, true);
  assert.equal(combo.quarantine.length, 1);
  const after = combo.issuableAfter.map((q) => `${q.station}/${q.ref}`).sort();
  assert.deepEqual(after, ['A/R', 'B/Q']); // B/R 被隔离，不得出具
});

test('CLI 变体 foreign 回放返回隔离后的可出具清单', () => {
  const scenario = loadScenarioSync(caseUrl);
  const result = runVariant(scenario, 'foreign');
  assert.equal(result.trial.detected, true);
  assert.equal(result.trial.quarantine.length, 1);
  assert.deepEqual(result.issuable.map((q) => `${q.station}/${q.ref}@${q.actualTime}`).sort(),
    ['A/R@1', 'B/Q@6']);
});

test('wider-only-late 合成案例的外来试读隔离 N/R 段且保留 W 与 QN', () => {
  const scenario = loadScenarioSync(new URL('../examples/wider-only-late.json', import.meta.url));
  const manager = new CalibrationManager(scenario);
  manager.replay();
  manager.trialRead({ station: 'N', ref: 'R3', tick: 6, generation: 1 });
  const issuable = manager.issuableQualifications().map((q) => `${q.station}/${q.ref}`).sort();
  // 规范回放中 N/R3@6 原本等号可行，但试读隔离了 N/R3 段
  assert.deepEqual(issuable, ['N/QN', 'W/R3']);
  assert.equal(manager.quarantine[0].fromTick, 5);
});

test('顶层独立检查点代次不符时，replay 自动隔离受影响段', () => {
  const scenario = normalizeScenario({
    transferTicks: 1,
    references: [
      { id: 'R9', generation: 9, baseError: 1, ratePerTick: 1, maxStableSpan: [0, 10],
        profiles: { shade: 0, sun: 1 }, exposure: [{ span: [0, 10], profile: 'shade' }] },
    ],
    ports: [
      { id: 'S1', errorMax: 5, window: [0, 6], stable: [0, 5], initialRef: 'R9' },
      { id: 'S2', errorMax: 2, window: [2, 10], stable: [3, 9] },
    ],
    events: [
      ['accept', 'R9', 'S1', 0],
      ['sample', 'S1', 'R9', 1],
      ['release', 'R9', 'S1', 2],
      ['accept', 'R9', 'S2', 3],
      ['sample', 'S2', 'R9', 4],
    ],
    checkpoints: [
      { id: 'CP-INDEP-1', port: 'S2', ref: 'R9', tick: 4, generation: 8, independent: true },
    ],
  });
  const manager = replayScenario(scenario);
  assert.equal(manager.quarantine.length, 1);
  assert.equal(manager.quarantine[0].station, 'S2');
  // S1 的旧资格仍出具；S2/R9 样本即便阴凉 U=1≤2 也因隔离不得出具
  const issuable = manager.issuableQualifications().map((q) => `${q.station}/${q.ref}`);
  assert.deepEqual(issuable, ['S1/R9']);
  const cpRead = manager.trialReads.find((r) => r.checkpointId === 'CP-INDEP-1');
  assert.ok(cpRead);
  assert.equal(cpRead.generationMismatch, true);
});

test('兼容方向查询：directionalCompatibility 明确参考->端口方向与预算', async () => {
  const { directionalCompatibility } = await import('../src/windows.mjs');
  const scenario = loadScenarioSync(caseUrl);
  const a = directionalCompatibility(scenario, 'R', 'A', 1);
  assert.equal(a.compatible, true);
  const b = directionalCompatibility(scenario, 'R', 'B', 6);
  assert.equal(b.compatible, false);
  assert.equal(b.checks.budgetOk, false);
  // 设备 A 不能作为参考
  const reverse = directionalCompatibility(scenario, 'A', 'B', 6);
  assert.equal(reverse.compatible, false);
});

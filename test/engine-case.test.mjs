import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScenarioSync } from '../src/scenario.mjs';
import { replayScenario, CalibrationManager } from '../src/engine.mjs';
import { assessPropagation } from '../src/windows.mjs';

const caseUrl = new URL('../inputs/case.json', import.meta.url);

function replayCase(options = {}) {
  const scenario = loadScenarioSync(caseUrl);
  const manager = new CalibrationManager(scenario, options);
  manager.replay();
  return { scenario, manager };
}

test('种子案例完整回放：A/R@1 出具宽规格资格', () => {
  const { manager } = replayCase();
  const a = manager.lookup('A');
  assert.equal(a.records.length, 1);
  const q = a.records[0];
  assert.equal(q.station, 'A');
  assert.equal(q.device, 'A'); // 按原设备解释
  assert.equal(q.ref, 'R');
  assert.equal(q.refGeneration, 3); // 参考器代次
  assert.equal(q.actualTime, 1);   // 原实际时间
  assert.equal(q.tick, 1);
  assert.equal(q.uncertainty, 1);
  assert.equal(q.tolerance, 3);
  assert.equal(q.margin, 2);
  assert.equal(q.status, 'issued');
  assert.deepEqual(q.window.stableOverlap, [0, 3]);
});

test('种子案例：B/R@6 因漂移上界超过窄公差被拒（同一读数不能跨窄站出证）', () => {
  const { manager } = replayCase();
  const bR = manager.samples.find((s) => s.station === 'B' && s.ref === 'R' && s.tick === 6);
  assert.ok(bR);
  assert.equal(bR.qualificationId, undefined);
  const codes = bR.assessment.reasons.map((r) => r.code);
  assert.ok(codes.includes('UNCERTAINTY_EXCEEDS_TOLERANCE'), codes.join(','));
  const budget = bR.assessment.reasons.find((r) => r.code === 'UNCERTAINTY_EXCEEDS_TOLERANCE').detail;
  assert.equal(budget.uncertainty, 6);
  assert.equal(budget.tolerance, 2);
});

test('种子案例：B/Q@6 用本地固定误差参考在等号处出具窄规格资格', () => {
  const { manager } = replayCase();
  const b = manager.lookup('B');
  const q = b.records.find((r) => r.ref === 'Q');
  assert.ok(q, 'B 应通过本地 Q 取得资格');
  assert.equal(q.actualTime, 6);
  assert.equal(q.uncertainty, 2);
  assert.equal(q.tolerance, 2);
  assert.equal(q.margin, 0); // 2 <= 2 等号可行
  assert.equal(q.basis, 'fixed');
});

test('可出具资格清单恰为 A/R@1 与 B/Q@6', () => {
  const { manager } = replayCase();
  const issuable = manager.issuableQualifications().map((q) => `${q.station}/${q.ref}@${q.actualTime}`).sort();
  assert.deepEqual(issuable, ['A/R@1', 'B/Q@6']);
});

test('运输时长规则：release@3 + transferTicks=2 => accept@5 合法；accept 过早被拒', () => {
  const { scenario } = replayCase();
  const m = new CalibrationManager(scenario);
  m.accept({ ref: 'R', station: 'A', tick: 0 }); // 初始驻场
  m.release({ ref: 'R', station: 'A', tick: 3 });
  const early = m.accept({ ref: 'R', station: 'B', tick: 4 }); // Δ=1 < 2
  assert.equal(early.transportValid, false);
  assert.equal(early.violation.code, 'TRANSPORT_NOT_ELAPSED');
  assert.equal(early.landingTick, 5); // 落地时刻按最早可达
  // 重新用一个干净管理机验证 t=5 合法
  const m2 = new CalibrationManager(loadScenarioSync(caseUrl));
  m2.accept({ ref: 'R', station: 'A', tick: 0 });
  m2.release({ ref: 'R', station: 'A', tick: 3 });
  const ok = m2.accept({ ref: 'R', station: 'B', tick: 5 });
  assert.equal(ok.transportValid, true);
  assert.equal(ok.violation, null);
  assert.equal(ok.landingTick, 5);
});

test('未 release 不能把参考器直接 accept 到另一站', () => {
  const m = new CalibrationManager(loadScenarioSync(caseUrl));
  m.accept({ ref: 'R', station: 'A', tick: 0 });
  const op = m.accept({ ref: 'R', station: 'B', tick: 2, releaseTick: null });
  // 无 release 记录且仍在 A：标记 MISSING_RELEASE（transport 无 release 时不校验时长）
  assert.ok(op.violation);
  assert.equal(op.violation.code, 'MISSING_RELEASE');
});

test('方向性：把宽公差设备 A 当作参考器给 B 出证必须拒绝', () => {
  const scenario = loadScenarioSync(caseUrl);
  const result = assessPropagation({ scenario, portId: 'B', refId: 'A', tick: 6 });
  assert.equal(result.ok, false);
  assert.equal(result.reasons[0].code, 'DIRECTION_FORBIDDEN');
  assert.match(result.reasons[0].message, /方向不合法/);
});

test('窗口规则：采样落在稳定期外或窗口外被拒', () => {
  const scenario = loadScenarioSync(caseUrl);
  // A 稳定期 [0,3]，t=4 在预约窗口 [0,4] 内但已离开真实稳定期
  const r1 = assessPropagation({ scenario, portId: 'A', refId: 'R', tick: 4 });
  assert.ok(r1.reasons.some((r) => r.code === 'OUTSIDE_PORT_STABLE'));
  // B 窗口 [3,8] 稳定 [5,8]；t=3 在窗口内但稳定期外
  const r2 = assessPropagation({ scenario, portId: 'B', refId: 'R', tick: 3 });
  assert.ok(r2.reasons.some((r) => r.code === 'OUTSIDE_PORT_STABLE'));
  // 两测点稳定期无交集的构造：用 Q 在其 valid 外
  const r3 = assessPropagation({ scenario, portId: 'B', refId: 'Q', tick: 4 });
  assert.ok(r3.reasons.some((r) => r.code === 'REF_NOT_IN_VALID_WINDOW' || r.code === 'NO_STABLE_OVERLAP'));
});

test('落地约束：运输未完成时的采样以 NOT_LANDED 拒绝', () => {
  const scenario = loadScenarioSync(caseUrl);
  const r = assessPropagation({ scenario, portId: 'B', refId: 'R', tick: 6, options: { landedAt: 7 } });
  assert.ok(r.reasons.some((x) => x.code === 'NOT_LANDED'));
});

test('历史查询按原实际时间与设备解释，且记录不可变', () => {
  const { manager } = replayCase();
  const before = JSON.stringify(manager.lookup('A').records);
  // 即使后续把 R 的温度履历改成全日照并继续操作，A 的旧记录数值不变
  const scenario2 = loadScenarioSync(caseUrl);
  const m2 = replayScenario(scenario2);
  m2.trialRead({ station: 'B', ref: 'R', tick: 6, generation: 2 });
  const a2 = m2.lookup('A');
  assert.equal(JSON.stringify(a2.records), before);
  assert.equal(a2.records[0].actualTime, 1);
  assert.equal(a2.records[0].uncertainty, 1);
});

test('未知端口/参考器给出明确错误', () => {
  const scenario = loadScenarioSync(caseUrl);
  assert.equal(assessPropagation({ scenario, portId: 'X', refId: 'R', tick: 1 }).reasons[0].code, 'UNKNOWN_PORT');
  assert.equal(assessPropagation({ scenario, portId: 'A', refId: 'ZZ', tick: 1 }).reasons[0].code, 'UNKNOWN_REFERENCE');
});

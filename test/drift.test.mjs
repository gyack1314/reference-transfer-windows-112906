import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScenarioSync } from '../src/scenario.mjs';
import { driftUpperBound, referenceUncertainty, maxProfileBound } from '../src/drift.mjs';
import { overlapDuration, intersectSpans, containsTick } from '../src/time.mjs';

const casePath = new URL('../inputs/case.json', import.meta.url);

test('时间工具：闭区间归属与时长积分', () => {
  assert.equal(containsTick([5, 8], 8), true);
  assert.equal(containsTick([5, 8], 4), false);
  assert.deepEqual(intersectSpans([0, 3], [0, 8]), [0, 3]);
  assert.deepEqual(intersectSpans([0, 3], [5, 8]), null);
  // 相邻分段 [0,1] 与 [1,8] 时长不重复
  assert.equal(overlapDuration([0, 1], 6), 1);
  assert.equal(overlapDuration([1, 8], 6), 5);
  assert.equal(overlapDuration([1, 8], 1), 0);
});

test('R 的漂移上界按实际温度档与持续时间累计（种子数值）', () => {
  const s = loadScenarioSync(casePath);
  const R = s.refs.get('R');
  assert.equal(maxProfileBound(R), 1);
  const expected = { 0: 1, 1: 1, 2: 2, 3: 3, 5: 5, 6: 6, 7: 7, 8: 8 };
  for (const [t, u] of Object.entries(expected)) {
    assert.equal(driftUpperBound(R, Number(t)).value, u, `U_R(${t}) 应为 ${u}`);
  }
  // t=6 的累计明细：阴凉 1 时长贡献 0；日照 [1,6] 时长 5 贡献 5；baseError 1
  const d6 = driftUpperBound(R, 6);
  assert.equal(d6.baseError, 1);
  const sun = d6.breakdown.find((b) => b.profile === 'sun');
  assert.equal(sun.duration, 5);
  assert.equal(sun.contribution, 5);
});

test('control.shaded 全阴凉履历下漂移恒为 baseError', () => {
  const s = loadScenarioSync(casePath);
  const R = s.refs.get('R');
  const shaded = s.control.shaded;
  for (const t of [1, 5, 6, 7, 8]) {
    assert.equal(driftUpperBound(R, t, { exposure: shaded }).value, 1, `shaded U(${t})=1`);
  }
});

test('exposure 未覆盖时段按最大档保守计费，不能假定阴凉', () => {
  const s = loadScenarioSync(casePath);
  const R = s.refs.get('R');
  // 只给 [0,2] 阴凉覆盖，t=5 时 [2,5] 共 3 时长无履历 -> 按最大档 sun=1
  const d = driftUpperBound(R, 5, { exposure: [{ span: [0, 2], profile: 'shade' }] });
  // base 1 + 阴凉贡献 0 + 缺口 3*1 = 4
  assert.equal(d.value, 4);
  assert.equal(d.uncoveredDuration, 3);
  assert.ok(d.breakdown.some((b) => b.kind === 'uncovered-gap'));
});

test('运输腿计入暴露（extraLegs 追加）', () => {
  const s = loadScenarioSync(casePath);
  const R = s.refs.get('R');
  const base = driftUpperBound(R, 3).value; // t3: base1 + sun[1,3] 时长2 = 3
  const withLeg = driftUpperBound(R, 3, { extraLegs: [{ duration: 2, profile: 'sun' }] });
  assert.equal(withLeg.value, base + 2);
});

test('Q 是固定误差参考：U 恒为 baseError，且仅在 valid 窗口可用', () => {
  const s = loadScenarioSync(casePath);
  const Q = s.refs.get('Q');
  assert.equal(Q.kind, 'fixed');
  assert.equal(driftUpperBound(Q, 6).value, 2);
  assert.equal(referenceUncertainty(Q, 6).available, true);
  const out = referenceUncertainty(Q, 4); // valid [5,8]
  assert.equal(out.available, false);
  assert.equal(out.reason, 'REF_OUTSIDE_VALID_WINDOW');
});

test('新合成场景支持 references/ports 数组与 boot→generation 别名', () => {
  const s = loadScenarioSync(new URL('../examples/contention.json', import.meta.url));
  assert.equal(s.refs.get('R2').generation, 7);
  assert.equal(s.ports.get('P2').fallback, 'Q2');
  assert.equal(s.appointments.length, 2);
  assert.equal(s.checkpoints[0].id, 'CP-P1-01');
});

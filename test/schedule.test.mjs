import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadScenarioSync } from '../src/scenario.mjs';
import { planAppointments, analyzeLateArrival, buildHandoverChain, findEarliestFeasibleTick } from '../src/schedule.mjs';
import { buildFullReport } from '../src/report.mjs';

const caseUrl = new URL('../inputs/case.json', import.meta.url);

test('种子移交链：release@3 + 运输2 => 落地@5，无违规', () => {
  const s = loadScenarioSync(caseUrl);
  const chain = buildHandoverChain(s);
  assert.equal(chain.legs.length, 1);
  const leg = chain.legs[0];
  assert.equal(leg.ref, 'R');
  assert.equal(leg.fromStation, 'A');
  assert.equal(leg.toStation, 'B');
  assert.equal(leg.releaseTick, 3);
  assert.equal(leg.transportTicks, 2);
  assert.equal(leg.landingTick, 5);
  assert.equal(leg.transportValid, true);
  assert.equal(chain.violations.length, 0);
});

test('运输覆盖为 4 时，种子 accept@5 构成 TRANSPORT_NOT_ELAPSED，落地推到 7', () => {
  const s = loadScenarioSync(caseUrl);
  const chain = buildHandoverChain(s, { transportTicksOverride: 4 });
  assert.equal(chain.violations.length, 1);
  assert.equal(chain.violations[0].code, 'TRANSPORT_NOT_ELAPSED');
  assert.equal(chain.legs[0].landingTick, 7);
});

test('种子排程：B/R@6 不可行（预算），B/Q 本地兜底可行', () => {
  const s = loadScenarioSync(caseUrl);
  const plan = planAppointments(s);
  const b = plan.appointments.find((a) => a.port === 'B');
  assert.ok(b);
  assert.equal(b.intendedAssessment.ok, false);
  assert.ok(b.intendedAssessment.reasons.some((r) => r.code === 'UNCERTAINTY_EXCEEDS_TOLERANCE'));
  assert.equal(b.fallback.feasible, true);
  assert.equal(b.fallback.ref, 'Q');
  assert.equal(b.status, 'shared_ref_infeasible_use_local');
  assert.ok(b.rescheduleOptions.some((o) => o.kind === 'use_local_reference'));
});

test('迟到 4 tick 专项：落地 t=7、U=7，窄规格 B(2) 阻断，Q 仍可出证', () => {
  const s = loadScenarioSync(caseUrl);
  const late = analyzeLateArrival(s, {
    refId: 'R', stationId: 'B', releaseTick: 3, transportTicks: 4, plannedTick: 6,
  });
  assert.equal(late.landingTick, 7);
  assert.equal(late.remainingStableSpan[0], 7);
  assert.equal(late.uncertaintyAtLanding, 7);
  assert.equal(late.narrowSpecCompletion, 'blocked');
  assert.equal(late.localFallback.feasible, true);
  assert.equal(late.localFallback.ref, 'Q');
  assert.match(late.decision, /不能用 R 宣告完成/);
  // 落地后扫描不到满足 B 公差的 tick
  assert.equal(late.earliestFeasible.feasible, false);
  assert.equal(late.earliestFeasible.reason, 'BUDGET_NEVER_MET');
});

test('迟到只够较宽规格：wider-only-late 案例落地 U=7 满足 W(8) 不满足 N(6)', () => {
  const s = loadScenarioSync(new URL('../examples/wider-only-late.json', import.meta.url));
  const ctrl = s.control.lateTransport;
  const late = analyzeLateArrival(s, ctrl);
  assert.equal(late.landingTick, 7);
  assert.equal(late.uncertaintyAtLanding, 7);
  assert.deepEqual(late.specsSatisfiedAtLanding.map((x) => x.port), ['W']);
  assert.deepEqual(late.specsNotSatisfiedAtLanding.map((x) => x.port), ['N']);
  assert.equal(late.narrowSpecCompletion, 'blocked');
  assert.equal(late.localFallback.feasible, true); // QN U=5 ≤ 6
  // 不能宣告更窄 N 完成；选项包含本地参考与重新安排
  assert.ok(late.decision.includes('QN'));
});

test('争用案例：P1 申请使 P2 计划 t=6 被运输链推后到 t=7，产生改期因果', () => {
  const s = loadScenarioSync(new URL('../examples/contention.json', import.meta.url));
  const plan = planAppointments(s);
  assert.equal(plan.summary.conflicts, 1);
  const c = plan.displacements[0];
  assert.equal(c.type, 'SHARED_REFERENCE_CASCADE');
  assert.equal(c.driverApplication, 'APP-P1-01');
  assert.equal(c.displacedApplication, 'APP-P2-01');
  assert.equal(c.earliestFeasibleLanding, 7);
  assert.equal(c.requestedTick, 6);
  assert.match(c.reason, /APP-P1-01/);
  assert.match(c.reason, /APP-P2-01/);
  assert.match(c.reason, /必须改期/);
  // 因果链包含释放、运输、落地、计划时刻
  const events = c.chain.map((x) => x.event).join(' | ');
  assert.match(events, /释放/);
  assert.match(events, /运输 3 tick/);
  assert.match(events, /落地确认/);
  // P1 本身宽规格可行
  const p1 = plan.appointments.find((a) => a.appointmentId === 'APP-P1-01');
  assert.equal(p1.status, 'slot_feasible');
  assert.equal(p1.intendedAssessment.ok, true);
  // P2 有本地 Q2 选项
  const p2 = plan.appointments.find((a) => a.appointmentId === 'APP-P2-01');
  assert.equal(p2.fallback.feasible, true);
  assert.equal(p2.fallback.ref, 'Q2');
});

test('调度可被 --transport 覆盖：争用案例运输缩短为 1 时 P2 按时落地', () => {
  const s = loadScenarioSync(new URL('../examples/contention.json', import.meta.url));
  const plan = planAppointments(s, { transportTicks: 1 });
  const p2 = plan.appointments.find((a) => a.appointmentId === 'APP-P2-01');
  // P1 work@4 释放 + 1 => 落地 5；计划 t=6 不再迟到（但预算仍不满足 P2 窄公差）
  assert.equal(p2.incomingLeg.landingTick, 5);
  assert.equal(p2.late, false);
  assert.equal(plan.displacements.length, 0);
  assert.equal(p2.status, 'shared_ref_infeasible_use_local');
});

test('shaded 覆盖排程：阴凉履历下 P2 在 t=6 计量可行（U=1≤2）', () => {
  const s = loadScenarioSync(new URL('../examples/contention.json', import.meta.url));
  const shaded = [{ span: [0, 12], profile: 'shade' }];
  const plan = planAppointments(s, { exposure: shaded });
  const p2 = plan.appointments.find((a) => a.appointmentId === 'APP-P2-01');
  // 落地 7 的约束仍在（运输时间不变），t=6 早于落地 -> intended 失败于 NOT_LANDED；
  // 但最早可行扫描从 7 起，阴凉 U(7)=1 ≤ 2 => t=7 可行
  assert.equal(p2.earliestFeasible.feasible, true);
  assert.equal(p2.earliestFeasible.tick, 7);
  assert.equal(p2.earliestFeasible.uncertainty, 1);
  assert.equal(p2.status, 'reschedule_needed');
});

test('findEarliestFeasibleTick 在种子 A 站返回 t=0 起首个可行点', () => {
  const s = loadScenarioSync(caseUrl);
  const found = findEarliestFeasibleTick(s, 'A', 'R', { earliest: 0 });
  assert.equal(found.feasible, true);
  assert.equal(found.tick, 0); // U(0)=1 ≤ 3
});

test('报告为种子事件链生成结构化跨站改期因果（含迟到推延）', () => {
  const report = buildFullReport(loadScenarioSync(caseUrl));
  const cs = report.schedule.crossStation;
  assert.equal(cs.type, 'EVENT_HANDOVER_CASCADE');
  assert.equal(cs.reference, 'R');
  assert.equal(cs.legs[0].fromStation, 'A');
  assert.equal(cs.legs[0].toStation, 'B');
  assert.equal(cs.legs[0].landingTick, 5);
  assert.equal(cs.canonical.feasible, true);
  assert.equal(cs.lateCascade.newLandingTick, 7);
  assert.ok(cs.lateCascade.lateChainViolations.some((v) => v.code === 'TRANSPORT_NOT_ELAPSED'));
  assert.match(cs.answer, /必须改期|改期/);
  assert.match(cs.answer, /t=7/);
});

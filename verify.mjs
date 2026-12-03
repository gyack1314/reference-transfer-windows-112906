#!/usr/bin/env node
// 端到端验收脚本：对 inputs/case.json 跑完整引擎，核对题目要求的关键结论。
// 运行：node verify.mjs   （或 npm run verify）
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadScenarioSync } from './src/scenario.mjs';
import { buildFullReport } from './src/report.mjs';
import { planAppointments, analyzeLateArrival } from './src/schedule.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const casePath = join(root, 'inputs', 'case.json');
const checks = [];
function check(name, cond, detail = '') {
  checks.push({ name, ok: Boolean(cond), detail });
}

const scenario = loadScenarioSync(casePath);
const report = buildFullReport(scenario);

// 1. 资格出具
const key = (q) => `${q.station}/${q.ref}@${q.actualTime}`;
const issuableKeys = report.answers.issuable.map(key);
check('A 站宽规格由 R@t=1 出具（U=1 ≤ 3）',
  report.answers.issuable.some((q) => q.station === 'A' && q.ref === 'R' && q.actualTime === 1 &&
    q.uncertainty === 1 && q.tolerance === 3), JSON.stringify(issuableKeys));
check('B 站窄规格由本地 Q@t=6 出具（U=2 ≤ 2 等号）',
  report.answers.issuable.some((q) => q.station === 'B' && q.ref === 'Q' && q.actualTime === 6 &&
    q.uncertainty === 2 && q.tolerance === 2), JSON.stringify(issuableKeys));
check('可出具清单恰为 A/R@1 与 B/Q@6',
  JSON.stringify([...issuableKeys].sort()) === JSON.stringify(['A/R@1', 'B/Q@6']),
  JSON.stringify(issuableKeys));

// 2. B/R 窄公差被拒
const br = report.answers.blocked.find((s) => s.station === 'B' && s.ref === 'R' && s.tick === 6);
check('B/R@6 因漂移 U=6 > 公差 2 被拒',
  br && br.reasons.some((r) => r.code === 'UNCERTAINTY_EXCEEDS_TOLERANCE' && r.detail?.uncertainty === 6),
  br ? br.reasons.map((r) => r.code).join(',') : 'missing');

// 3. 移交运输时长
const leg = report.schedule.chain.legs[0];
check('release@3 + transport 2 => accept@5 合法落地',
  leg && leg.releaseTick === 3 && leg.transportTicks === 2 && leg.landingTick === 5 && leg.transportValid);

// 4. 外来试读 -> 段隔离 + 旧区间保留
const fr = report.controls.foreignReading;
check('外来试读代次 2 ≠ 登记 3，检出中途变化', fr?.detected === true);
check('隔离 R@B 段 [5,8]',
  fr?.quarantine.some((q) => q.ref === 'R' && q.station === 'B' && q.fromTick === 5 && q.toTick === 8),
  JSON.stringify(fr?.quarantine.map((q) => [q.fromTick, q.toTick])));
check('隔离后 A/R@1 与 B/Q@6 仍可独立查询',
  JSON.stringify(fr?.issuableAfterTrial.map(key).sort()) === JSON.stringify(['A/R@1', 'B/Q@6']));

// 5. 迟到情景
const late = report.controls.lateTransport.analysis;
check('迟到 transport=4 => 落地 t=7、U=7', late.landingTick === 7 && late.uncertaintyAtLanding === 7);
check('迟到后 B 更窄规格(2)不能用 R 宣告完成', late.narrowSpecCompletion === 'blocked');
check('迟到后本地 Q 仍可出证（U=2 ≤ 2）', late.localFallback?.feasible === true && late.localFallback.ref === 'Q');

// 6. 阴凉反事实
const sh = report.controls.shaded;
check('全阴凉履历下 R@6 U=1，B/R 计量上可出证',
  sh.qualifications.some((q) => q.station === 'B' && q.ref === 'R' && q.uncertainty === 1));
check('阴凉 + 外来试读组合下 B/R 仍被隔离',
  report.controls.shadedForeign?.mismatchDetected === true &&
  JSON.stringify(report.controls.shadedForeign.issuableAfter.map(key).sort()) ===
    JSON.stringify(['A/R@1', 'B/Q@6']));

// 7. 新合成预约争用 -> 改期因果
const contention = loadScenarioSync(join(root, 'examples', 'contention.json'));
const plan = planAppointments(contention);
check('新合成争用场景检出 1 条改期因果（APP-P1-01 -> APP-P2-01，落地 t=7）',
  plan.displacements.length === 1 &&
  plan.displacements[0].driverApplication === 'APP-P1-01' &&
  plan.displacements[0].displacedApplication === 'APP-P2-01' &&
  plan.displacements[0].earliestFeasibleLanding === 7,
  JSON.stringify(plan.displacements.map((c) => [c.driverApplication, c.displacedApplication, c.earliestFeasibleLanding])));

// 8. 宽/窄规格梯队
const wide = loadScenarioSync(join(root, 'examples', 'wider-only-late.json'));
const wl = analyzeLateArrival(wide, wide.control.lateTransport);
check('迟到只够较宽规格：U=7 满足 W(8) 不满足 N(6)',
  wl.specsSatisfiedAtLanding.map((x) => x.port).join() === 'W' &&
  wl.specsNotSatisfiedAtLanding.map((x) => x.port).join() === 'N' &&
  wl.narrowSpecCompletion === 'blocked');

let failed = 0;
for (const c of checks) {
  console.log(`${c.ok ? '✅' : '❌'} ${c.name}${c.ok ? '' : `\n   细节：${c.detail}`}`);
  if (!c.ok) failed += 1;
}
console.log(`\n验收 ${checks.length - failed}/${checks.length} 通过`);
if (failed) {
  console.error(`verify.mjs：${failed} 项验收失败`);
  process.exit(1);
}
console.log('VERIFY OK：本地设备校准核验、移交管理、隔离与改期解释均符合预期。');

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = resolve(root, 'src/cli.mjs');
const caseFile = resolve(root, 'inputs/case.json');
const contention = resolve(root, 'examples/contention.json');
const widerLate = resolve(root, 'examples/wider-only-late.json');

function run(args, { cwd = root } = {}) {
  const got = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  return got;
}

function jsonRun(args) {
  const got = run(args);
  assert.equal(got.status, 0, `命令失败：${args.join(' ')}\n${got.stderr}`);
  try {
    return JSON.parse(got.stdout);
  } catch (error) {
    throw new Error(`输出不是 JSON：${args.join(' ')}\nSTDOUT:${got.stdout}\nSTDERR:${got.stderr}`, { cause: error });
  }
}

test('CLI 无参数等价于 evaluate 内置 case，报告含全部关键结论', () => {
  const got = run([]);
  assert.equal(got.status, 0, got.stderr);
  const report = JSON.parse(got.stdout);
  assert.equal(report.schema, 'caltransfer-report/v1');
  const issuable = report.answers.issuable.map((q) => `${q.station}/${q.ref}@${q.actualTime}`).sort();
  assert.deepEqual(issuable, ['A/R@1', 'B/Q@6']);
  const blocked = report.answers.blocked.map((s) => `${s.station}/${s.ref}@${s.tick}`);
  assert.deepEqual(blocked, ['B/R@6']);
  assert.ok(report.controls.foreignReading.detected);
  assert.equal(report.controls.lateTransport.analysis.landingTick, 7);
  assert.equal(report.controls.shaded.qualifications.some((q) => q.station === 'B' && q.ref === 'R'), true);
});

test('CLI evaluate --human 输出中文关键结论', () => {
  const got = run(['evaluate', caseFile, '--human']);
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /可出具的资格/);
  assert.match(got.stdout, /A 站设备 ← R/);
  assert.match(got.stdout, /B 站设备 ← Q/);
  assert.match(got.stdout, /UNCERTAINTY_EXCEEDS_TOLERANCE/);
  assert.match(got.stdout, /改期/);
});

test('CLI qualify 与 lookup 子命令', () => {
  const q = jsonRun(['qualify', caseFile]);
  assert.deepEqual(q.issuable.map((x) => `${x.station}/${x.ref}`).sort(), ['A/R', 'B/Q']);
  assert.equal(q.blocked[0].ref, 'R');

  const qb = jsonRun(['qualify', caseFile, '--station', 'B']);
  assert.deepEqual(qb.issuable.map((x) => x.ref), ['Q']);

  const a = jsonRun(['lookup', 'A', caseFile]);
  assert.equal(a.station, 'A');
  assert.equal(a.records[0].actualTime, 1);
  assert.equal(a.interpretedBy, 'original-actual-time-and-device');

  // lookup 支持从任意 cwd 用绝对路径
  const got = run(['lookup', 'A', caseFile], { cwd: '/tmp' });
  assert.equal(got.status, 0, got.stderr);
  assert.equal(JSON.parse(got.stdout).records[0].ref, 'R');
});

test('CLI trial 接受试读并输出隔离与保留资格', () => {
  const r = jsonRun(['trial', caseFile]);
  assert.equal(r.trialRead.generationMismatch, true);
  assert.equal(r.quarantine[0].ref, 'R');
  assert.deepEqual(r.issuableAfter.map((q) => `${q.station}/${q.ref}`).sort(), ['A/R', 'B/Q']);

  const consistent = jsonRun(['trial', caseFile, '--generation', '3']);
  assert.equal(consistent.trialRead.generationMismatch, false);
  assert.equal(consistent.quarantine.length, 0);
});

test('CLI handover 校验运输时长与落地后计量', () => {
  const ok = jsonRun(['handover', caseFile, '--ref', 'R', '--station', 'B', '--tick', '5', '--release-tick', '3', '--transport', '2']);
  assert.equal(ok.handover.transportValid, true);
  assert.equal(ok.handover.landingTick, 5);

  const late = jsonRun(['handover', caseFile, '--ref', 'R', '--station', 'B', '--tick', '7', '--release-tick', '3', '--transport', '4']);
  assert.equal(late.handover.transportValid, true);
  assert.equal(late.assessment.ok, false);
  assert.ok(late.assessment.reasons.some((r) => r.code === 'UNCERTAINTY_EXCEEDS_TOLERANCE'));

  const tooEarly = jsonRun(['handover', caseFile, '--ref', 'R', '--station', 'B', '--tick', '4', '--release-tick', '3', '--transport', '2']);
  assert.equal(tooEarly.handover.transportValid, false);
  assert.equal(tooEarly.handover.earliestAccept, 5);
});

test('CLI load 新合成端口/参考器/预约', () => {
  const r = jsonRun(['load', contention]);
  assert.equal(r.ok, true);
  assert.equal(r.transferTicks, 3);
  assert.deepEqual(r.ports.map((p) => p.id), ['P1', 'P2']);
  assert.deepEqual(r.references.map((x) => x.id), ['R2', 'Q2']);
  assert.equal(r.appointments.length, 2);
  assert.equal(r.checkpoints[0].id, 'CP-P1-01');
});

test('CLI schedule 输出争用改期因果，--transport 可覆盖', () => {
  const r = jsonRun(['schedule', contention]);
  assert.equal(r.summary.conflicts, 1);
  const c = r.displacements[0];
  assert.equal(c.driverApplication, 'APP-P1-01');
  assert.equal(c.displacedApplication, 'APP-P2-01');
  assert.match(c.reason, /必须改期/);

  const short = jsonRun(['schedule', contention, '--transport', '1']);
  assert.equal(short.displacements.length, 0);
});

test('CLI schedule --shaded 使用阴凉履历重算', () => {
  const r = jsonRun(['schedule', contention, '--shaded']);
  const p2 = r.appointments.find((a) => a.appointmentId === 'APP-P2-01');
  assert.equal(p2.earliestFeasible.feasible, true);
  assert.equal(p2.earliestFeasible.uncertainty, 1);
});

test('CLI explain 回答四类核心问题', () => {
  const r = jsonRun(['explain', caseFile]);
  const qs = Object.fromEntries(r.questions.map((q) => [q.question, q.answer]));
  assert.ok(qs['哪些资格能出具？'].length === 2);
  assert.ok(qs['哪些样本不能出具、为什么？'].length === 1);
  assert.ok(Array.isArray(qs['为何一处申请使另一处需要改期？']));
  const quarantineAnswer = qs['代次变化隔离了哪些段、哪些仍可独立查询？'];
  assert.equal(quarantineAnswer.foreignControl.detected, true);
  assert.deepEqual(quarantineAnswer.foreignControl.issuableAfterTrial.map((q) => q.station).sort(), ['A', 'B']);
});

test('CLI evaluate --variant foreign-shaded 在组合反事实下隔离生效', () => {
  const r = jsonRun(['evaluate', widerLate, '--variant', 'foreign-shaded']);
  assert.equal(r.variant, 'foreign-shaded');
  assert.equal(r.trial.detected, true);
  // N/R3 被隔离；只剩 W/R3 与 N/QN
  assert.deepEqual(r.issuable.map((q) => `${q.station}/${q.ref}`).sort(), ['N/QN', 'W/R3']);
});

test('CLI inspect 仍检查内置资料且损坏目录报错带文件名', () => {
  const ok = run(['inspect']);
  assert.equal(ok.status, 0);
  assert.deepEqual(JSON.parse(ok.stdout).files.map((f) => f.name), ['case.json']);

  const badDir = resolve(root, 'test', 'fixtures-bad');
  mkdirSync(badDir, { recursive: true });
  writeFileSync(resolve(badDir, 'broken.json'), '[');
  try {
    const bad = run(['inspect', badDir]);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /broken\.json/);
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }
});

test('CLI 载入不存在的文件以非零退出并给出错误', () => {
  const got = run(['load', resolve(root, 'does-not-exist.json')]);
  assert.notEqual(got.status, 0);
  assert.match(got.stderr, /无法读取场景文件|错误/);
});

test('bin/caltransfer.mjs 可作为可执行入口', () => {
  const bin = resolve(root, 'bin', 'caltransfer.mjs');
  const got = spawnSync(process.execPath, [bin, 'qualify', caseFile], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.ok(JSON.parse(got.stdout).issuable.length === 2);
});

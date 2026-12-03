#!/usr/bin/env node
//  caltransfer CLI —— 参考器移交 / 校准核验 / 预约改期查询。
//
//  用法：
//    node src/cli.mjs evaluate [case.json] [--human] [--variant canonical|shaded|late|foreign|late-shaded|foreign-shaded]
//    node src/cli.mjs inspect [资料目录]
//    node src/cli.mjs load <scenario.json>
//    node src/cli.mjs qualify [case.json] [--station A]
//    node src/cli.mjs lookup <station> [case.json]
//    node src/cli.mjs schedule [case.json] [--transport N] [--shaded] [--human]
//    node src/cli.mjs trial [case.json] [--station B] [--ref R] [--tick 6] [--generation 2]
//    node src/cli.mjs handover [case.json] --ref R --station B --tick 5 [--release-tick 3] [--transport 2]
//    node src/cli.mjs explain [case.json] [--human]
//
//  所有查询默认输出 JSON（便于程序核验）；--human 输出中文报告。

import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadScenarioSync, ScenarioError } from './scenario.mjs';
import { replayScenario } from './engine.mjs';
import { buildFullReport, formatHumanReport, runVariant, deriveLateParams } from './report.mjs';
import { planAppointments, analyzeLateArrival, buildHandoverChain, scenarioHorizon } from './schedule.mjs';
import { assessPropagation } from './windows.mjs';
import { inspectInputs } from '../inspect-inputs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CASE = join(HERE, '..', 'inputs', 'case.json');

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.includes('=') ? arg.indexOf('=') : -1;
      const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const inline = eq >= 0 ? arg.slice(eq + 1) : null;
      if (inline != null) { flags[key] = inline; continue; }
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) { flags[key] = next; i += 1; }
      else flags[key] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(error) {
  const message = error instanceof ScenarioError ? error.message : (error?.stack ? error.message : String(error));
  process.stderr.write(`错误：${message}\n`);
  process.exitCode = 1;
}

function resolveCasePath(positional, flags, positionalIndex = 0) {
  const p = flags.case ?? positional[positionalIndex];
  return p ? resolve(process.cwd(), p) : DEFAULT_CASE;
}

const COMMANDS = new Set(['evaluate', 'inspect', 'load', 'qualify', 'lookup', 'schedule', 'trial', 'handover', 'explain', 'help', '--help', '-h']);

async function main() {
  const argv = process.argv.slice(2);
  const { positional, flags } = parseArgs(argv);
  const command = COMMANDS.has(positional[0]) ? positional.shift() : 'evaluate';

  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`caltransfer —— 港区温漂基准器预约移交与测点复用

用法:
  node src/cli.mjs ${'evaluate'} [case.json] [--human] [--variant <name>]
  node src/cli.mjs inspect [资料目录]
  node src/cli.mjs load <scenario.json>
  node src/cli.mjs qualify [case.json] [--station <id>]
  node src/cli.mjs lookup <station> [case.json]
  node src/cli.mjs schedule [case.json] [--transport <ticks>] [--shaded] [--human]
  node src/cli.mjs trial [case.json] [--station B] [--ref R] [--tick 6] [--generation 2]
  node src/cli.mjs handover [case.json] --ref R --station B --tick <t> [--release-tick <t>] [--transport <n>]
  node src/cli.mjs explain [case.json] [--human]

变体: canonical(默认) | shaded | late | foreign | late-shaded | foreign-shaded
`);
    return;
  }

  if (command === 'inspect') {
    const dir = positional[0] ?? join(HERE, '..', 'inputs');
    const files = await inspectInputs(resolve(process.cwd(), dir));
    printJson({ files });
    return;
  }

  if (command === 'load') {
    const path = positional[0] ?? flags.path;
    if (!path) throw new Error('用法：node src/cli.mjs load <scenario.json>');
    const scenario = loadScenarioSync(resolve(process.cwd(), path));
    printJson({
      ok: true,
      source: scenario.source,
      title: scenario.title,
      transferTicks: scenario.transferTicks,
      references: [...scenario.refs.values()].map((r) => ({
        id: r.id, kind: r.kind, generation: r.generation, baseError: r.baseError,
        ratePerTick: r.ratePerTick, stableSpan: r.stableSpan, profiles: r.profiles,
        exposureSegments: r.exposure.length, home: r.home,
      })),
      ports: [...scenario.ports.values()].map((p) => ({
        id: p.id, name: p.name, tolerance: p.tolerance, window: p.window, stable: p.stable,
        fallback: p.fallback, initialRef: p.initialRef,
      })),
      appointments: scenario.appointments,
      checkpoints: scenario.checkpoints,
      eventCount: scenario.events.length,
      control: scenario.control,
    });
    return;
  }

  if (command === 'lookup') {
    const station = positional[0];
    if (!station) throw new Error('用法：node src/cli.mjs lookup <station> [case.json]');
    const lookupPath = resolveCasePath(positional, flags, 1);
    const lookupScenario = loadScenarioSync(lookupPath);
    const manager = replayScenario(lookupScenario);
    printJson(manager.lookup(station));
    return;
  }

  const casePath = resolveCasePath(positional, flags);
  const scenario = loadScenarioSync(casePath);

  if (command === 'evaluate') {
    if (flags.variant && flags.variant !== 'canonical') {
      const result = runVariant(scenario, String(flags.variant));
      if (flags.human) {
        process.stdout.write(`${result.variant} 变体：\n`);
        for (const q of result.issuable) {
          process.stdout.write(`  ✓ ${q.station}/${q.ref}@t=${q.actualTime} U=${q.uncertainty} ≤ ${q.tolerance}\n`);
        }
        if (result.trial) process.stdout.write(`  试读代次不一致：${result.trial.detected}；隔离 ${result.trial.quarantine.length} 段\n`);
      } else {
        printJson({ variant: result.variant, transferTicks: result.transferTicks, trial: result.trial,
          issuable: result.issuable, snapshot: result.snapshot });
      }
      return;
    }
    const report = buildFullReport(scenario);
    if (flags.human) process.stdout.write(`${formatHumanReport(report)}\n`);
    else printJson(report);
    return;
  }

  if (command === 'explain') {
    const report = buildFullReport(scenario);
    if (flags.human) {
      process.stdout.write(`${formatHumanReport(report)}\n`);
    } else {
      printJson({
        source: report.source,
        questions: [
          { question: '哪些资格能出具？', answer: report.answers.issuable },
          { question: '哪些样本不能出具、为什么？', answer: report.answers.blocked },
          { question: '为何一处申请使另一处需要改期？', answer: report.answers.narrative,
            conflicts: report.schedule.displacements, crossStation: report.schedule.crossStation },
          { question: '代次变化隔离了哪些段、哪些仍可独立查询？',
            answer: { quarantine: report.canonical.quarantine,
              foreignControl: report.controls.foreignReading ? {
                detected: report.controls.foreignReading.detected,
                quarantine: report.controls.foreignReading.quarantine,
                issuableAfterTrial: report.controls.foreignReading.issuableAfterTrial,
                preserved: report.controls.foreignReading.preservedLookup,
              } : null } },
          { question: '迟到运输与温度履历的影响？', answer: report.controls.lateTransport ?? null },
        ],
      });
    }
    return;
  }

  if (command === 'qualify') {
    const manager = replayScenario(scenario);
    let issuable = manager.issuableQualifications().map((q) => ({
      id: q.id, station: q.station, device: q.device, ref: q.ref,
      referenceGeneration: q.refGeneration, tick: q.tick, actualTime: q.actualTime,
      uncertainty: q.uncertainty, tolerance: q.tolerance, margin: q.margin, basis: q.basis,
      recordedInterval: q.window.recordedInterval, status: q.status,
    }));
    let blocked = manager.samples.filter((s) => !s.qualificationId).map((s) => ({
      id: s.id, station: s.station, ref: s.ref, tick: s.tick,
      uncertainty: s.assessment.uncertainty?.value ?? null,
      reasons: s.assessment.reasons.map((r) => ({ code: r.code, message: r.message, detail: r.detail ?? null })),
    }));
    if (flags.station) {
      issuable = issuable.filter((q) => q.station === String(flags.station));
      blocked = blocked.filter((s) => s.station === String(flags.station));
    }
    printJson({ source: casePath, stationFilter: flags.station ?? null, issuable, blocked });
    return;
  }

  if (command === 'schedule') {
    const transportOverride = flags.transport ? Number(flags.transport) : null;
    let exposure = null;
    if (flags.shaded) {
      exposure = Array.isArray(scenario.control?.shaded)
        ? scenario.control.shaded.map((s) => ({ span: s.span, profile: s.profile }))
        // 未提供 control.shaded 时，按“全程阴凉档”覆盖整个场景视野（shade 上界 0）。
        : [{ span: [0, scenarioHorizon(scenario)], profile: 'shade' }];
    }
    const plan = planAppointments(scenario, { transportTicks: transportOverride, exposure });
    if (flags.human) {
      process.stdout.write(`排程摘要：${JSON.stringify(plan.summary)}\n`);
      for (const a of plan.appointments) {
        process.stdout.write(`- ${a.appointmentId} ${a.port}←${a.ref} 意图t=${a.intendedTick} 落地=${a.landedAt} 状态=${a.status} 决策=${a.decision}\n`);
        for (const opt of a.rescheduleOptions) process.stdout.write(`    选项[${opt.kind}] ${opt.description}\n`);
      }
      for (const c of plan.displacements) process.stdout.write(`! 冲突：${c.reason}\n`);
    } else {
      printJson({ source: casePath, transportOverride, shaded: Boolean(exposure), ...plan });
    }
    return;
  }

  if (command === 'trial') {
    const fr = scenario.control?.foreignReading ?? {};
    const station = String(flags.station ?? fr.station ?? 'B');
    const ref = String(flags.ref ?? fr.ref ?? 'R');
    const tick = Number(flags.tick ?? fr.tick ?? 6);
    const generation = flags.generation != null ? Number(flags.generation)
      : (fr.boot != null ? Number(fr.boot) : null);
    const manager = replayScenario(scenario);
    const read = manager.trialRead({ station, ref, tick, generation, source: 'cli-trial' });
    printJson({
      trialRead: { id: read.id, station, ref, tick, reportedGeneration: read.reportedGeneration,
        registeredGeneration: read.registeredGeneration, generationMismatch: read.generationMismatch },
      quarantine: manager.quarantine,
      issuableAfter: manager.issuableQualifications().map((q) => ({
        id: q.id, station: q.station, ref: q.ref, tick: q.tick, actualTime: q.actualTime,
        uncertainty: q.uncertainty, tolerance: q.tolerance, status: q.status,
      })),
      lookups: Object.fromEntries([...scenario.ports.keys()].map((id) => [id, manager.lookup(id)])),
      evidenceBySegment: manager.queryEvidence(),
    });
    return;
  }

  if (command === 'handover') {
    const refId = String(flags.ref ?? 'R');
    const station = String(flags.station ?? 'B');
    const tick = Number(flags.tick ?? 5);
    const releaseTick = flags['release-tick'] != null ? Number(flags['release-tick']) : null;
    const transport = flags.transport != null ? Number(flags.transport) : scenario.transferTicks;
    const ref = scenario.refs.get(refId);
    const port = scenario.ports.get(station);
    if (!ref) throw new Error(`未知参考器 ${refId}`);
    if (!port) throw new Error(`未知端口 ${station}`);
    let transportValid = true;
    let earliestAccept = tick;
    let landingTick = tick;
    if (releaseTick != null) {
      const delta = tick - releaseTick;
      transportValid = delta >= transport;
      earliestAccept = releaseTick + transport;
      landingTick = Math.max(tick, earliestAccept);
    }
    const assessment = assessPropagation({
      scenario, portId: station, refId, tick,
      options: { landedAt: landingTick },
    });
    printJson({
      handover: { ref: refId, station, acceptTick: tick, releaseTick, transportTicks: transport,
        elapsedDelta: releaseTick == null ? null : tick - releaseTick,
        transportValid, earliestAccept, landingTick,
        note: releaseTick == null ? '初始驻场交接（无前置释放）' : undefined },
      assessment: { ok: assessment.ok, decision: assessment.decision,
        overlap: assessment.overlap, uncertainty: assessment.uncertainty,
        checks: assessment.checks, reasons: assessment.reasons.map((r) => ({ code: r.code, message: r.message })) },
    });
    return;
  }

  throw new Error(`未知命令：${command}（运行 --help 查看用法）`);
}

main().catch(fail);

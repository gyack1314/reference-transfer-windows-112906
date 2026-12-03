// 汇总报告：把回放、排程、隔离与三个 control 反事实（迟到运输 / 外来试读 /
// 全阴凉履历）组装成稳定的 JSON 报告，并提供中文可读文本。

import { CalibrationManager, replayScenario } from './engine.mjs';
import { planAppointments, analyzeLateArrival, buildHandoverChain } from './schedule.mjs';
import { driftUpperBound } from './drift.mjs';
import { normalizeScenario } from './scenario.mjs';
import { spanLabel } from './time.mjs';

const briefQual = (q) => ({
  id: q.id, station: q.station, device: q.device, ref: q.ref,
  referenceGeneration: q.refGeneration, tick: q.tick, actualTime: q.actualTime,
  uncertainty: q.uncertainty, tolerance: q.tolerance, margin: q.margin, basis: q.basis,
  recordedInterval: q.window?.recordedInterval ?? null, status: q.status,
});

const briefSample = (s) => ({
  id: s.id, station: s.station, ref: s.ref, tick: s.tick,
  status: s.qualificationId ? 'issued' : 'rejected',
  qualificationId: s.qualificationId ?? null,
  uncertainty: s.assessment?.uncertainty?.value ?? null,
  reasons: (s.assessment?.reasons ?? []).map((r) => ({ code: r.code, message: r.message, detail: r.detail ?? null })),
  quarantinedBy: s.quarantinedBy ?? null,
});

function cloneScenario(scenario) {
  // 规范化场景内是 Map；用结构化克隆会丢失 Map？structuredClone 支持 Map。
  const clone = structuredClone(scenario);
  // structuredClone 后 Map 仍是 Map，确认类型。
  if (!(clone.refs instanceof Map)) {
    // 极端兜底：重新规范化原始 JSON 不可得时，手工重建。
    throw new Error('场景克隆失败');
  }
  return clone;
}

/** 从事件与 control 推断迟到分析的参数。 */
export function deriveLateParams(scenario, lateControl, foreignControl = null) {
  const transportTicks = typeof lateControl === 'number'
    ? lateControl
    : (lateControl?.transportTicks ?? lateControl?.transport ?? scenario.transferTicks);
  const targetStation = lateControl?.station ?? foreignControl?.station
    ?? [...scenario.events].reverse()
      .map((e) => (Array.isArray(e) && e[0] === 'request' ? String(e[1]) : null))
      .find(Boolean)
    ?? [...scenario.ports.keys()].at(-1);
  const targetRef = lateControl?.ref ?? foreignControl?.ref
    ?? scenario.appointments.at(-1)?.ref
    ?? [...scenario.refs.keys()][0];

  // 找该参考器在目标站 accept 之前最近的 release。
  let releaseTick = null;
  for (const e of scenario.events) {
    if (Array.isArray(e) && e[0] === 'release' && String(e[1]) === String(targetRef)) {
      releaseTick = Number(e[3]);
    }
  }
  if (releaseTick == null) releaseTick = lateControl?.releaseTick ?? 0;

  let plannedTick = lateControl?.plannedTick ?? foreignControl?.tick ?? null;
  if (plannedTick == null) {
    const sample = scenario.events.find((e) => Array.isArray(e) && e[0] === 'sample' &&
      String(e[1]) === String(targetStation) && String(e[2]) === String(targetRef));
    plannedTick = sample ? Number(sample[3]) : Number(releaseTick) + Number(transportTicks);
  }
  return { refId: String(targetRef), stationId: String(targetStation), releaseTick, transportTicks: Number(transportTicks), plannedTick: Number(plannedTick) };
}

function analyzeForeignControl(scenario, foreign) {
  const manager = replayScenario(scenario);
  const read = manager.trialRead({
    station: foreign.station, ref: foreign.ref, tick: foreign.tick,
    generation: foreign.boot ?? foreign.generation, source: 'control.foreignReading',
  });
  return {
    input: foreign,
    readId: read.id,
    detected: Boolean(read.generationMismatch),
    reportedGeneration: read.reportedGeneration,
    registeredGeneration: read.registeredGeneration,
    quarantine: manager.quarantine.map((q) => ({ ...q })),
    issuableAfterTrial: manager.issuableQualifications().map(briefQual),
    recordsAfterTrial: manager.records.map(briefQual),
    preservedLookup: {
      A: manager.lookup('A'),
      [foreign.station]: manager.lookup(foreign.station),
    },
    evidenceBySegment: manager.queryEvidence(),
  };
}

function analyzeShadedControl(scenario, shaded) {
  const targetRefId = scenario.control?.foreignReading?.ref ?? scenario.appointments.at(-1)?.ref ?? [...scenario.refs.keys()][0];
  const targetStation = scenario.control?.foreignReading?.station
    ?? scenario.events.find((e) => Array.isArray(e) && e[0] === 'sample' && String(e[2]) === String(targetRefId))?.[1]
    ?? scenario.ports.keys().next().value;
  const clone = cloneScenario(scenario);
  const ref = clone.refs.get(String(targetRefId));
  const exposure = shaded.map((seg) => ({ span: [Number(seg.span[0]), Number(seg.span[1])], profile: String(seg.profile) }));
  ref.exposure = exposure;
  // 若档位未在 profiles 中，补一个 0 上界（shade 语义）。
  for (const seg of exposure) {
    if (!(seg.profile in ref.profiles)) ref.profiles[seg.profile] = 0;
  }
  const manager = replayScenario(clone);
  const curve = [0, 1, 3, 5, 6, 7, 8].map((t) => ({ tick: t, uncertainty: driftUpperBound(ref, t).value }));
  const plan = planAppointments(clone);
  return {
    targetRef: targetRefId,
    targetStation: String(targetStation),
    exposure,
    uncertaintyCurve: curve,
    qualifications: manager.records.map(briefQual),
    rejected: manager.samples.filter((s) => !s.qualificationId).map(briefSample),
    scheduleSummary: plan.summary,
    appointments: plan.appointments.map((a) => ({
      appointmentId: a.appointmentId, port: a.port, ref: a.ref, intendedTick: a.intendedTick,
      status: a.status, decision: a.decision, landedAt: a.landedAt,
      intendedReasons: a.intendedAssessment?.reasons?.map((r) => r.code) ?? [],
      earliestFeasible: a.earliestFeasible, fallback: a.fallback,
    })),
  };
}

function analyzeLateControl(scenario, lateControl, foreignControl) {
  const params = deriveLateParams(scenario, lateControl, foreignControl);
  const analysis = analyzeLateArrival(scenario, params);
  const chainLate = buildHandoverChain(scenario, { transportTicksOverride: params.transportTicks });
  return {
    params,
    chainViolationsWithLateTransport: chainLate.violations.map((v) => ({
      code: v.code, ref: v.ref, station: v.station, acceptTick: v.acceptTick,
      releaseTick: v.releaseTick, requiredTransport: v.requiredTransport, actualDelta: v.actualDelta, message: v.message,
    })),
    analysis,
  };
}

/**
 * 针对事件脚本型场景（如种子 case.json）重建跨站移交的结构化改期因果。
 * 预约数组型场景的同类结论在 schedule.displacements。
 */
function buildCrossStationExplanation(scenario, controls) {
  const chain = buildHandoverChain(scenario);
  // 纯预约场景（无事件移交腿、无迟到控制）的争用因果由 schedule.displacements 表达。
  if (chain.legs.length === 0 && scenario.control?.lateTransport == null) return null;
  const legs = chain.legs.map((leg) => ({
    id: leg.id, ref: leg.ref, fromStation: leg.fromStation, toStation: leg.toStation,
    releaseTick: leg.releaseTick, transportTicks: leg.transportTicks,
    actualAcceptTick: leg.actualAcceptTick, landingTick: leg.landingTick,
    transportValid: leg.transportValid,
  }));

  let lateCascade = null;
  if (scenario.control?.lateTransport != null) {
    const params = deriveLateParams(
      scenario, scenario.control.lateTransport, scenario.control.foreignReading ?? null,
    );
    const lateChain = buildHandoverChain(scenario, { transportTicksOverride: params.transportTicks });
    lateCascade = {
      params,
      canonicalTransportTicks: scenario.transferTicks,
      canonicalAcceptValid: chain.violations.length === 0,
      lateChainViolations: lateChain.violations.map((v) => ({
        code: v.code, acceptTick: v.acceptTick, releaseTick: v.releaseTick,
        requiredTransport: v.requiredTransport, actualDelta: v.actualDelta, message: v.message,
      })),
      newLandingTick: params.releaseTick + params.transportTicks,
      lateAnalysis: controls.lateTransport?.analysis ?? null,
    };
  }

  const firstLeg = legs[0];
  const answer = firstLeg
    ? `共享参考器 ${firstLeg.ref} 是单台资源：${firstLeg.fromStation} 站在 t=${firstLeg.releaseTick} 释放后，` +
      `必须经过 ${firstLeg.transportTicks} tick 实物运输（运输同时累计温度暴露），最早 t=${firstLeg.landingTick} 才能在 ` +
      `${firstLeg.toStation} 落地确认并测量。${firstLeg.toStation} 的申请（request@${firstLeg.releaseTick} 前后）` +
      `把参考器的占用链从 ${firstLeg.fromStation} 切到 ${firstLeg.toStation}；${firstLeg.fromStation} 已记下的旧区间不受影响、仍可查询，` +
      `但其 t>${firstLeg.releaseTick} 的新申请若需要同一参考器就必须改期。` +
      (lateCascade
        ? ` 若运输迟到为 ${lateCascade.params.transportTicks} tick，则落地推迟到 t=${lateCascade.newLandingTick}，` +
          `${lateCascade.lateAnalysis?.decision ?? '后段窄规格校准只能改期或改用本地参考'}。`
        : '')
    : '场景中没有 accept/release 移交腿；争用关系见 schedule.displacements。';

  return {
    type: 'EVENT_HANDOVER_CASCADE',
    reference: firstLeg?.ref ?? [...scenario.refs.keys()][0] ?? null,
    legs,
    canonical: { feasible: chain.violations.length === 0, violations: chain.violations },
    lateCascade,
    answer,
  };
}

/** 中文因果叙述：回答“为何一处申请使另一处需要改期”。 */
function buildNarrative(scenario, canonical, schedule, controls) {
  const lines = [];
  const issued = canonical.records.filter((q) => q.status === 'issued');
  const blocked = canonical.samples.filter((s) => !s.qualificationId);

  lines.push(`场景 ${scenario.title ?? scenario.source ?? 'case'}：共享参考器 ${[...scenario.refs.values()].filter((r) => r.kind === 'recorded').map((r) => r.id).join('/') || [...scenario.refs.keys()].join('/')}，` +
    `运输时长 ${scenario.transferTicks} tick。`);

  for (const q of issued) {
    lines.push(`· 可出具：${q.station} 站设备由 ${q.ref}（代次 ${q.refGeneration}）在原实际时刻 t=${q.actualTime} 核验，` +
      `漂移上界 U=${q.uncertainty} ≤ 公差 ${q.tolerance}（余量 ${q.margin}），稳定交集 ${spanLabel(q.window.stableOverlap)}。`);
  }
  for (const s of blocked) {
    const codes = s.assessment.reasons.map((r) => r.code).join(',');
    lines.push(`· 不能出具：${s.station} 站用 ${s.ref} 在 t=${s.tick} 的样本被拒（${codes}）；` +
      s.assessment.reasons.map((r) => r.message).join('；'));
  }

  const chain = schedule.chain;
  for (const leg of chain.legs) {
    lines.push(`· 移交链：${leg.ref} 于 t=${leg.releaseTick} 从 ${leg.fromStation} 释放，运输 ${leg.transportTicks} tick，` +
      `t=${leg.actualAcceptTick} 在 ${leg.toStation} accept（落地确认 t=${leg.landingTick}，运输耗时校验 ${leg.transportValid ? '通过' : '不通过'}）。`);
  }

  // 正式的多预约冲突（新合成预约场景）。
  for (const c of schedule.displacements) {
    lines.push(`· 改期因果：${c.reason}`);
  }

  // 种子式跨站关系 + 迟到控制。
  if (controls.lateTransport) {
    const lt = controls.lateTransport;
    lines.push(`· 迟到情景：运输变为 ${lt.params.transportTicks} tick，${lt.params.refId} 于 t=${lt.params.releaseTick} 释放后最早 t=${lt.analysis.landingTick} 落地；` +
      `原计划 t=${lt.params.plannedTick} 的试读/采样早于落地或窗口不足。${lt.analysis.decision}。` +
      `可选：使用本地参考 ${lt.analysis.localFallback?.ref ?? '（无）'}（${lt.analysis.localFallback?.feasible ? '可出证' : '不可用'}），或重新安排。`);
  }
  if (controls.foreignReading?.detected) {
    const fr = controls.foreignReading;
    lines.push(`· 代次变化：${fr.input.ref} 在 ${fr.input.station} t=${fr.input.tick} 试读自报代次 ${fr.reportedGeneration}，` +
      `与登记 ${fr.registeredGeneration} 不符；已隔离 ${fr.quarantine.map((q) => `[${q.fromTick},${q.toTick}]`).join(',')} 段；` +
      `第一站旧区间与本地参考确证仍可独立查询（可出具 ${fr.issuableAfterTrial.map((q) => `${q.station}/${q.ref}@${q.actualTime}`).join('、') || '无'}）。`);
  }
  if (controls.shaded) {
    const sh = controls.shaded;
    const st = sh.targetStation ?? 'B';
    const bR = sh.qualifications.filter((q) => q.station === st && q.ref === sh.targetRef);
    const u6 = sh.uncertaintyCurve.find((c) => c.tick === 6)?.uncertainty;
    lines.push(`· 温度反事实：若全程为阴凉档（漂移上界 0/tick），${sh.targetRef} 在 t=6 的 U=${u6}；` +
      (bR.length ? `${st} 站用 ${sh.targetRef} 的样本可出具（U=${bR[0].uncertainty}≤${bR[0].tolerance}），说明温度履历是窄公差能否成立的关键。`
        : `${st} 站用该参考器的样本在阴凉履历下仍不能出具（或该站无对应样本）。`));
  }

  return lines;
}

/** 构建完整报告（默认 canonical + 全部 control 分析）。 */
export function buildFullReport(scenario) {
  const manager = replayScenario(scenario);
  const snap = manager.snapshot();
  const schedule = planAppointments(scenario);

  const controls = {};
  if (scenario.control?.foreignReading) {
    controls.foreignReading = analyzeForeignControl(scenario, scenario.control.foreignReading);
  }
  if (scenario.control?.lateTransport != null) {
    controls.lateTransport = analyzeLateControl(scenario, scenario.control.lateTransport, scenario.control.foreignReading ?? null);
  }
  if (Array.isArray(scenario.control?.shaded)) {
    controls.shaded = analyzeShadedControl(scenario, scenario.control.shaded);
    if (controls.foreignReading) {
      // 组合反事实：全阴凉 + 外来试读，验证隔离仍生效。
      const shadedClone = cloneScenario(scenario);
      const targetRefId = scenario.control.foreignReading.ref;
      const ref = shadedClone.refs.get(String(targetRefId));
      ref.exposure = scenario.control.shaded.map((seg) => ({ span: [Number(seg.span[0]), Number(seg.span[1])], profile: String(seg.profile) }));
      for (const seg of ref.exposure) if (!(seg.profile in ref.profiles)) ref.profiles[seg.profile] = 0;
      const m2 = replayScenario(shadedClone);
      const fr = scenario.control.foreignReading;
      const sampleBefore = m2.samples.find((s) => s.station === fr.station && s.ref === fr.ref && s.tick === fr.tick);
      const read = m2.trialRead({ station: fr.station, ref: fr.ref, tick: fr.tick, generation: fr.boot });
      controls.shadedForeign = {
        note: '全阴凉使 R 在 B 站计量上本可出证；外来试读发现代次变化后，该段必须隔离，资格不得出具',
        bRSampleBeforeTrial: sampleBefore ? { ok: sampleBefore.assessment.ok, uncertainty: sampleBefore.assessment.uncertainty?.value } : null,
        mismatchDetected: Boolean(read.generationMismatch),
        quarantine: m2.quarantine.map((q) => ({ id: q.id, fromTick: q.fromTick, toTick: q.toTick, reason: q.reason })),
        issuableAfter: m2.issuableQualifications().map(briefQual),
      };
    }
  }

  const narrative = buildNarrative(scenario, manager, schedule, controls);
  const crossStation = buildCrossStationExplanation(scenario, controls);

  const report = {
    schema: 'caltransfer-report/v1',
    title: scenario.title,
    source: scenario.source,
    transferTicks: scenario.transferTicks,
    // 顶层便捷别名：“哪些资格能出具 / 哪些样本被拒 / 隔离段”。
    qualifications: manager.issuableQualifications().map(briefQual),
    rejectedSamples: manager.samples.filter((s) => !s.qualificationId).map(briefSample),
    quarantine: manager.quarantine,
    references: [...scenario.refs.values()].map((r) => ({
      id: r.id, kind: r.kind, generation: r.generation, baseError: r.baseError,
      ratePerTick: r.ratePerTick, stableSpan: r.stableSpan, profiles: r.profiles,
      exposure: r.exposure, home: r.home,
    })),
    ports: [...scenario.ports.values()].map((p) => ({
      id: p.id, name: p.name, tolerance: p.tolerance, window: p.window, stable: p.stable,
      fallback: p.fallback, initialRef: p.initialRef,
    })),
    canonical: {
      operations: snap.operations,
      segments: snap.segments,
      records: snap.records.map(briefQual),
      samples: snap.samples,
      quarantine: snap.quarantine,
      evidenceBySegment: snap.evidence,
      lookup: snap.lookup,
    },
    schedule: {
      summary: schedule.summary,
      chain: { legs: schedule.chain.legs, violations: schedule.chain.violations, horizon: schedule.chain.horizon },
      appointments: schedule.appointments,
      displacements: schedule.displacements,
      crossStation,
    },
    controls,
    answers: {
      issuable: manager.issuableQualifications().map(briefQual),
      blocked: manager.samples.filter((s) => !s.qualificationId).map(briefSample),
      quarantine: manager.quarantine,
      narrative,
    },
  };
  return report;
}

/** 按变体执行单次回放（CLI --variant）。 */
export function runVariant(scenario, variant = 'canonical') {
  const v = String(variant);
  let working = scenario;
  let applyForeign = false;
  if (v.includes('shaded')) {
    const shaded = scenario.control?.shaded;
    if (!Array.isArray(shaded)) throw new Error('该场景没有 control.shaded，无法运行 shaded 变体');
    working = cloneScenario(scenario);
    const targetRefId = scenario.control?.foreignReading?.ref ?? scenario.appointments.at(-1)?.ref ?? [...scenario.refs.keys()][0];
    const ref = working.refs.get(String(targetRefId));
    ref.exposure = shaded.map((seg) => ({ span: [Number(seg.span[0]), Number(seg.span[1])], profile: String(seg.profile) }));
    for (const seg of ref.exposure) if (!(seg.profile in ref.profiles)) ref.profiles[seg.profile] = 0;
  }
  if (v.includes('late')) {
    const late = scenario.control?.lateTransport;
    const t = typeof late === 'number' ? late : late?.transportTicks;
    if (t == null) throw new Error('该场景没有 control.lateTransport，无法运行 late 变体');
    working = cloneScenario(working);
    working.transferTicks = Number(t);
  }
  if (v.includes('foreign')) {
    if (!scenario.control?.foreignReading) throw new Error('该场景没有 control.foreignReading，无法运行 foreign 变体');
    applyForeign = true;
  }
  const manager = replayScenario(working);
  let trial = null;
  if (applyForeign) {
    const fr = scenario.control.foreignReading;
    trial = manager.trialRead({ station: fr.station, ref: fr.ref, tick: fr.tick, generation: fr.boot ?? fr.generation });
  }
  return {
    variant: v,
    transferTicks: working.transferTicks,
    manager,
    trial: trial ? {
      id: trial.id, detected: trial.generationMismatch,
      reportedGeneration: trial.reportedGeneration, registeredGeneration: trial.registeredGeneration,
      quarantine: manager.quarantine,
    } : null,
    snapshot: manager.snapshot(),
    issuable: manager.issuableQualifications().map(briefQual),
  };
}

/** 中文可读报告。 */
export function formatHumanReport(report) {
  const out = [];
  out.push('================ 参考器移交与校准核验报告 ================');
  if (report.title) out.push(`场景：${report.title}`);
  if (report.source) out.push(`资料：${report.source}`);
  out.push(`运输时长：${report.transferTicks} tick`);
  out.push('');
  out.push('【可出具的资格】');
  if (report.answers.issuable.length === 0) out.push('  （无）');
  for (const q of report.answers.issuable) {
    out.push(`  ✓ ${q.id}：${q.station} 站设备 ← ${q.ref}（代次 ${q.referenceGeneration}）@原实际 t=${q.actualTime}` +
      `  U=${q.uncertainty} ≤ 公差 ${q.tolerance}（余量 ${q.margin}） 依据=${q.basis}`);
  }
  out.push('');
  out.push('【不能出具的样本】');
  if (report.answers.blocked.length === 0) out.push('  （无）');
  for (const s of report.answers.blocked) {
    out.push(`  ✗ ${s.station} 站 ← ${s.ref} @t=${s.tick}：${s.reasons.map((r) => r.code).join(', ')}`);
    for (const r of s.reasons) out.push(`      - ${r.message}`);
  }
  out.push('');
  out.push('【排程与改期因果】');
  for (const line of report.answers.narrative) out.push(`  ${line}`);
  out.push('');
  if (report.controls.foreignReading) {
    const f = report.controls.foreignReading;
    out.push('【外来试读 / 代次变化隔离】');
    out.push(`  检测到代次不一致：${f.detected ? '是' : '否'}（自报 ${f.reportedGeneration} / 登记 ${f.registeredGeneration}）`);
    for (const q of f.quarantine) out.push(`  隔离段 ${q.id}：${q.ref} @${q.station} [${q.fromTick},${q.toTick}] — ${q.reason}`);
    out.push(`  试读后仍可出具：${f.issuableAfterTrial.map((q) => `${q.station}/${q.ref}@${q.actualTime}`).join('、') || '无'}`);
    out.push('');
  }
  if (report.controls.lateTransport) {
    const l = report.controls.lateTransport;
    out.push('【迟到运输情景】');
    out.push(`  参数：${JSON.stringify(l.params)}`);
    out.push(`  落地 t=${l.analysis.landingTick}，落地时 U=${l.analysis.uncertaintyAtLanding}，剩余稳定期 ${spanLabel(l.analysis.remainingStableSpan)}`);
    out.push(`  结论：${l.analysis.decision}`);
    if (l.analysis.localFallback) out.push(`  本地参考 ${l.analysis.localFallback.ref}：feasible=${l.analysis.localFallback.feasible} U=${l.analysis.localFallback.uncertainty}`);
    out.push('');
  }
  if (report.controls.shaded) {
    const s = report.controls.shaded;
    out.push('【全阴凉温度反事实】');
    out.push(`  漂移曲线：${s.uncertaintyCurve.map((c) => `t${c.tick}:U=${c.uncertainty}`).join(' ')}`);
    out.push(`  可出具：${s.qualifications.map((q) => `${q.station}/${q.ref}@${q.tick}(U=${q.uncertainty})`).join('、') || '无'}`);
    out.push('');
  }
  if (report.schedule.displacements.length) {
    out.push('【预约冲突明细】');
    for (const c of report.schedule.displacements) out.push(`  ! ${c.reason}`);
  }
  out.push('========================================================');
  return out.join('\n');
}

// 供 CLI/测试直接从对象构建（绕过文件）。
export { normalizeScenario };

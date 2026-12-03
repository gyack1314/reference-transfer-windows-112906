// 预约与移交排程。
//
// 排程同时考虑三件事：
//   1) 实物运输时长 transferTicks（release/departure -> accept/landing）；
//   2) 驻场/运输温度履历对漂移上界的累计（drift 模块）；
//   3) 落地确认：只有 accept（landing confirmed）之后的 tick 才能测量。
//
// 单台共享参考器按时间顺序在端口间移交：前一段不释放，后一段不能落地。
// 本模块提供：
//   - buildHandoverChain：从 accept/release 事件重建 custody 腿与运输腿；
//   - findEarliestFeasibleTick：在窗口内扫描满足全部计量条件的最早 tick；
//   - planAppointments：对预约列表做顺序排程并给出冲突/改期解释；
//   - analyzeLateArrival：迟到情景（如 control.lateTransport）；
//   - detectContention：一处申请为何迫使另一处改期（因果链）。

import { intersectSpans, spanLabel } from './time.mjs';
import { driftUpperBound } from './drift.mjs';
import { assessPropagation } from './windows.mjs';
import { createIdGen } from './ids.mjs';

/**
 * 从事件脚本重建参考器移交链。
 * 事件约定：accept [kind,ref,station,tick]、release [kind,ref,station,tick]。
 * 初始 accept（此前没有 release）视为场景开始时的初始驻场，无需运输。
 */
export function buildHandoverChain(scenario, { transportTicksOverride = null } = {}) {
  const pid = createIdGen(3);
  const defaultTransport = transportTicksOverride ?? scenario.transferTicks ?? 0;
  const legs = [];
  const segments = [];
  const violations = [];
  const lastRelease = new Map(); // refId -> {station,tick,eventIndex}
  const openSegment = new Map(); // refId -> segment

  scenario.events.forEach((event, index) => {
    if (!Array.isArray(event)) return;
    const [kind, a, b, tickRaw] = event;
    const tick = Number(tickRaw);
    if (kind === 'release') {
      const refId = String(a);
      const station = String(b);
      const seg = openSegment.get(refId);
      if (seg) {
        seg.endTick = tick;
        seg.releasedAt = tick;
        openSegment.delete(refId);
      }
      lastRelease.set(refId, { station, tick, eventIndex: index });
    } else if (kind === 'accept') {
      const refId = String(a);
      const station = String(b);
      const release = lastRelease.get(refId);
      let transportValid = true;
      let transportDelta = null;
      let landingTick = tick;
      if (release) {
        transportDelta = tick - release.tick;
        if (transportDelta < defaultTransport) {
          transportValid = false;
          violations.push({
            code: 'TRANSPORT_NOT_ELAPSED',
            eventIndex: index,
            ref: refId, station,
            acceptTick: tick,
            releaseTick: release.tick,
            requiredTransport: defaultTransport,
            actualDelta: transportDelta,
            message: `参考器 ${refId} 在 t=${release.tick} 从 ${release.station} 释放，` +
              `运输需 ${defaultTransport} tick，最早 t=${release.tick + defaultTransport} 才能在 ${station} accept；` +
              `但 accept 发生在 t=${tick}（仅经过 ${transportDelta} tick）`,
          });
        }
        landingTick = Math.max(tick, release.tick + defaultTransport);
        legs.push({
          id: pid('LEG'), ref: refId, fromStation: release.station, toStation: station,
          releaseTick: release.tick, departureTick: release.tick,
          transportTicks: defaultTransport, actualAcceptTick: tick,
          landingTick, transportDelta, transportValid,
          exposureSpan: [release.tick, landingTick],
        });
        lastRelease.delete(refId);
      }
      const segment = {
        id: pid('SEG'), ref: refId, station,
        startTick: tick, // accept 记录时刻（落地确认）
        landingTick,
        endTick: null,
        initial: !release,
        acceptEventIndex: index,
      };
      segments.push(segment);
      openSegment.set(refId, segment);
    }
  });

  const horizon = scenarioHorizon(scenario);
  for (const seg of openSegment.values()) seg.endTick = horizon;

  return { legs, segments, violations, horizon };
}

export function scenarioHorizon(scenario) {
  let h = 0;
  for (const p of scenario.ports.values()) h = Math.max(h, p.window[1], p.stable[1]);
  for (const r of scenario.refs.values()) if (r.stableSpan) h = Math.max(h, r.stableSpan[1]);
  for (const ev of scenario.events) if (Array.isArray(ev) && ev[3] != null) h = Math.max(h, Number(ev[3]));
  return h;
}

/**
 * 在端口窗口 ∩ 稳定期 ∩ 参考稳定区间内，从 earliest 起扫描最早可出具资格的 tick。
 * recorded 参考漂移单调不减（各档上界非负），预算失败后更晚 tick 不会恢复。
 */
export function findEarliestFeasibleTick(scenario, portId, refId, {
  earliest = 0, landedAt = null, quarantine = [], exposure = null, extraLegs = [],
  scanTo = null,
} = {}) {
  const port = scenario.ports.get(String(portId));
  const ref = scenario.refs.get(String(refId));
  if (!port || !ref) return null;
  const lower = Math.max(earliest, port.window[0], port.stable[0], ref.stableSpan?.[0] ?? -Infinity,
    landedAt ?? -Infinity);
  const upper = Math.min(port.window[1], port.stable[1], ref.stableSpan?.[1] ?? Infinity,
    scanTo ?? Infinity);
  if (lower > upper) {
    return { feasible: false, tick: null, reason: 'NO_WINDOW_OVERLAP_AFTER_LANDING', lower, upper };
  }
  for (let t = Math.ceil(lower); t <= Math.floor(upper); t += 1) {
    const assessment = assessPropagation({
      scenario, portId, refId, tick: t, quarantine,
      options: { landedAt, exposure, extraLegs },
    });
    if (assessment.ok) {
      return { feasible: true, tick: t, assessment, lower, upper };
    }
    const budgetFail = assessment.reasons.some((r) => r.code === 'UNCERTAINTY_EXCEEDS_TOLERANCE');
    const quarantineFail = assessment.reasons.some((r) => r.code === 'QUARANTINED_SEGMENT');
    if (budgetFail || quarantineFail) {
      return {
        feasible: false, tick: null, reason: budgetFail ? 'BUDGET_NEVER_MET' : 'QUARANTINED',
        lower, upper, lastAssessment: assessment,
      };
    }
  }
  return { feasible: false, tick: null, reason: 'NO_FEASIBLE_TICK', lower, upper };
}

function summarizeAssessment(a) {
  return {
    ok: a.ok,
    decision: a.decision,
    uncertainty: a.uncertainty?.value ?? null,
    overlap: a.overlap,
    checks: a.checks,
    reasons: a.reasons.map((r) => ({ code: r.code, message: r.message, detail: r.detail ?? null })),
  };
}

function buildRescheduleOptions({ port, fallbackPlan, earliest, late, transport, landingTick }) {
  const options = [];
  if (fallbackPlan?.feasible) {
    options.push({
      kind: 'use_local_reference',
      ref: fallbackPlan.ref,
      tick: fallbackPlan.tick,
      description: `改用 ${port.id} 本地已有参考器 ${fallbackPlan.ref}（固定误差 ${fallbackPlan.uncertainty} ≤ 公差 ${port.tolerance}），按原实际时间记录`,
    });
  }
  if (earliest.feasible) {
    options.push({
      kind: 'reschedule_tick',
      tick: earliest.tick,
      description: `改到最早可行 tick=${earliest.tick}（落地=${landingTick ?? '已驻场'}，` +
        `U=${earliest.assessment.uncertainty?.value} ≤ ${port.tolerance}）`,
    });
  } else if (earliest.reason === 'BUDGET_NEVER_MET') {
    options.push({
      kind: 'reschedule_new_cycle',
      description: `当前温度履历时间轴内参考器漂移上界单调增长，落地后无法满足 ${port.id} 的 ${port.tolerance} 规格；` +
        '需安排阴凉/短暴露时段、更换或重置参考器代次，或改到新的参考周期',
    });
  }
  if (late) {
    options.push({
      kind: 'acknowledge_late_window',
      description: `运输迟到（落地 ${landingTick} 晚于计划采样）；若剩余稳定期只够较宽规格，` +
        `只能就宽规格出具资格，不得宣告更窄规格 ${port.tolerance} 校准完成`,
    });
  }
  return options;
}

/**
 * 对预约列表做顺序排程。
 * 事件脚本中已有的 accept/release 链用于确定种子场景（如 case.json）的驻场与落地；
 * 纯预约场景按预约时间顺序自行构造移交腿。
 */
export function planAppointments(scenario, options = {}) {
  const pid = createIdGen(3);
  const transportOverride = options.transportTicks ?? null;
  const exposureOverride = options.exposure ?? null;
  const chain = buildHandoverChain(scenario, { transportTicksOverride: transportOverride });

  const refState = new Map();
  const firstPortId = [...scenario.ports.keys()][0];
  for (const ref of scenario.refs.values()) {
    const seg = chain.segments.filter((s) => s.ref === ref.id).at(-1);
    const initialPort = [...scenario.ports.values()].find((p) => p.initialRef === ref.id)?.id;
    refState.set(ref.id, {
      refId: ref.id,
      station: seg?.station ?? ref.home ?? initialPort ?? firstPortId,
      lastWorkTick: null,
      lastAppointmentId: null,
      eventLandingTick: seg?.landingTick ?? null,
    });
  }

  const ordered = [...scenario.appointments].sort((a, b) =>
    (a.requestedTick ?? a.workTick ?? 0) - (b.requestedTick ?? b.workTick ?? 0));

  const results = [];
  for (const app of ordered) {
    const port = scenario.ports.get(app.port);
    const refId = app.ref ?? port.initialRef ?? port.fallback;
    const ref = scenario.refs.get(String(refId));
    const state = refState.get(String(refId));
    const transport = app.transportTicks ?? transportOverride ?? scenario.transferTicks ?? 0;

    let incomingLeg = null;
    let landedAt = null;

    if (state.station !== app.port) {
      // 上一使用段完成后即可发车；出发时刻取上一预约实际工作 tick（或事件释放时刻）。
      const departureTick = Number.isFinite(state.lastWorkTick)
        ? state.lastWorkTick
        : (chain.legs.filter((l) => l.ref === refId).at(-1)?.releaseTick ?? app.requestedTick ?? port.window[0]);
      const landingTick = departureTick + transport;
      incomingLeg = {
        id: pid('LEG'), ref: refId, fromStation: state.station, toStation: app.port,
        departureTick, transportTicks: transport, landingTick,
        driverAppointmentId: state.lastAppointmentId,
        exposureSpan: [departureTick, landingTick],
      };
      landedAt = landingTick;
      state.station = app.port;
    } else {
      // 已在本站：优先采用事件链给出的落地确认时刻。
      landedAt = state.eventLandingTick ?? null;
    }

    const intendedTick = app.workTick ?? app.requestedTick;
    const intended = intendedTick == null ? null : assessPropagation({
      scenario, portId: app.port, refId, tick: intendedTick,
      options: { landedAt, exposure: exposureOverride },
    });

    const earliest = findEarliestFeasibleTick(scenario, app.port, refId, {
      earliest: app.requestedTick ?? port.window[0],
      landedAt,
      exposure: exposureOverride,
    });

    const fallbackRef = port.fallback && scenario.refs.get(port.fallback);
    let fallbackPlan = null;
    if (fallbackRef && fallbackRef.id !== refId) {
      const fbTick = intendedTick ?? port.stable[0];
      const fb = assessPropagation({ scenario, portId: app.port, refId: fallbackRef.id, tick: fbTick, exposure: exposureOverride });
      fallbackPlan = {
        ref: fallbackRef.id, tick: fbTick, feasible: fb.ok,
        uncertainty: fb.uncertainty?.value ?? null, tolerance: port.tolerance,
        reasons: fb.reasons.map((r) => r.code),
      };
    }

    let status;
    let decision;
    if (intended?.ok) {
      status = 'slot_feasible';
      decision = 'issue_with_shared_reference';
    } else if (earliest.feasible) {
      status = 'reschedule_needed';
      decision = 'move_to_earliest_feasible_tick';
    } else if (fallbackPlan?.feasible) {
      status = 'shared_ref_infeasible_use_local';
      decision = `use_local_reference_${fallbackPlan.ref}`;
    } else {
      status = 'no_feasible_option';
      decision = 'reschedule_or_new_reference';
    }

    const late = landedAt != null && intendedTick != null && landedAt > intendedTick;
    const remainingStable = landedAt == null
      ? port.stable
      : intersectSpans([landedAt, Number.POSITIVE_INFINITY], port.stable);

    const result = {
      appointmentId: app.id,
      port: app.port,
      portName: port.name,
      ref: refId,
      requestedTick: app.requestedTick,
      intendedTick,
      incomingLeg,
      landedAt,
      intendedAssessment: intended ? summarizeAssessment(intended) : null,
      earliestFeasible: earliest.feasible
        ? { feasible: true, tick: earliest.tick, uncertainty: earliest.assessment.uncertainty?.value }
        : { feasible: false, reason: earliest.reason, detail: earliest.lastAssessment ? summarizeAssessment(earliest.lastAssessment) : null },
      fallback: fallbackPlan,
      late,
      landingAfterStableStart: landedAt != null && landedAt > port.stable[0],
      remainingStableSpan: remainingStable ? [remainingStable[0], remainingStable[1]] : null,
      status,
      decision,
      rescheduleOptions: buildRescheduleOptions({
        port, fallbackPlan, earliest, late, transport, landingTick: landedAt,
      }),
    };
    results.push(result);

    state.lastWorkTick = intended?.ok
      ? intendedTick
      : (earliest.feasible ? earliest.tick : intendedTick);
    state.lastAppointmentId = app.id;
    state.eventLandingTick = null;
  }

  const displacements = detectContention(results, scenario, pid);
  return { horizon: chain.horizon, chain, appointments: results, displacements, summary: summarizePlan(results, displacements) };
}

/**
 * 竞争检测：对每条带迁入腿且迟到/越窗的预约，生成“驱动申请 → 被改期申请”
 * 的因果链。驱动方是该参考器上一实际占用的预约（incomingLeg.driverAppointmentId），
 * 或事件移交链。
 */
export function detectContention(results, scenario, pid = createIdGen(3)) {
  const out = [];
  for (const r of results) {
    const port = scenario.ports.get(r.port);
    if (!r.incomingLeg) continue; // 事件链驻场的种子情景由报告叙述/迟到分析覆盖
    const leg = r.incomingLeg;
    const beyondStableEnd = r.landedAt > port.stable[1];
    // 只有“落地时刻挤压了计划窗口/稳定期”才构成资源争用意义上的改期因果；
    // 单纯计量预算不满足（漂移超公差）由 appointment.status 与 rescheduleOptions 表达。
    const timingConflict = r.late || beyondStableEnd;
    if (!timingConflict) continue;

    const driver = leg.driverAppointmentId
      ? results.find((x) => x.appointmentId === leg.driverAppointmentId)
      : null;
    const chainSteps = [
      { tick: leg.departureTick, event: `${driver ? driver.appointmentId + '（' + driver.port + '）' : leg.fromStation} 完成对 ${leg.ref} 的占用并释放` },
      { tick: leg.departureTick, event: `开始实物运输 ${leg.transportTicks} tick（运输同时计入温度暴露）` },
      { tick: leg.landingTick, event: `${leg.toStation} 落地确认（accept）` },
      { tick: r.intendedTick, event: `${r.appointmentId} 计划采样/校准时刻` },
    ];
    out.push({
      id: pid('CONF'),
      type: 'SHARED_REFERENCE_CASCADE',
      reference: r.ref,
      driverApplication: leg.driverAppointmentId ?? `handover:${leg.fromStation}->${leg.toStation}`,
      driverPort: leg.fromStation,
      displacedApplication: r.appointmentId,
      displacedPort: r.port,
      chain: chainSteps,
      requestedTick: r.intendedTick,
      earliestFeasibleLanding: r.landedAt,
      stableSpan: port.stable,
      reasonCode: beyondStableEnd ? 'LANDING_AFTER_STABLE_END' : 'LANDING_AFTER_REQUESTED_TICK',
      reason: `${driver ? `申请 ${driver.appointmentId}（${driver.port}）先占用共享参考器 ${r.ref}，其释放时刻 t=${leg.departureTick} ` : `共享参考器 ${r.ref} 从 ${leg.fromStation} 移交，出发 t=${leg.departureTick} `}` +
        `加上 ${leg.transportTicks} tick 实物运输后，${r.appointmentId}（${r.port}，真实稳定期 ${spanLabel(port.stable)}）最早 t=${r.landedAt} 才落地确认；` +
        (r.late ? `晚于其计划时刻 t=${r.intendedTick}。` : '落地已不在计划时刻之前。') +
        (beyondStableEnd ? ' 落地已超出稳定期末端，原窗口完全不可用。' : '') +
        `因此 ${r.appointmentId} 必须改期${port.fallback ? `，或改用本地已有参考 ${port.fallback}` : ''}。`,
      options: r.rescheduleOptions,
    });
  }
  return out;
}

function summarizePlan(results, displacements) {
  const byStatus = {};
  for (const r of results) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  return {
    total: results.length,
    byStatus,
    conflicts: displacements.length,
    issuableViaShared: results.filter((r) => r.status === 'slot_feasible').map((r) => r.appointmentId),
    needsReschedule: results.filter((r) => r.status === 'reschedule_needed' || r.status === 'no_feasible_option')
      .map((r) => r.appointmentId),
    canUseLocalFallback: results.filter((r) => r.fallback?.feasible).map((r) => ({
      appointment: r.appointmentId, fallback: r.fallback.ref,
    })),
  };
}

/**
 * 迟到专项分析（control.lateTransport）。
 * 给定释放时刻与迟到运输时长，计算新落地时刻、剩余稳定期、
 * 以及在该时刻参考器漂移下哪些规格仍可出具（宽/窄判定）。
 */
export function analyzeLateArrival(scenario, {
  refId = null, stationId = null, ref: refAlias = null, station: stationAlias = null,
  releaseTick = 3, transportTicks = 4,
  plannedTick = 6, exposure = null,
} = {}) {
  const refKey = String(refId ?? refAlias ?? 'R');
  const stationKey = String(stationId ?? stationAlias ?? 'B');
  const port = scenario.ports.get(stationKey);
  const refObj = scenario.refs.get(refKey);
  if (!port || !refObj) throw new Error(`迟到分析需要已知端口/参考器：${stationKey}/${refKey}`);
  const landingTick = Number(releaseTick) + Number(transportTicks);
  const remaining = intersectSpans([landingTick, Number.POSITIVE_INFINITY], port.stable);
  const uAtLanding = driftUpperBound(refObj, landingTick, exposure ? { exposure } : {}).value;
  const uAtPlanned = driftUpperBound(refObj, Number(plannedTick), exposure ? { exposure } : {}).value;

  const earliest = findEarliestFeasibleTick(scenario, stationKey, refKey, {
    earliest: landingTick, landedAt: landingTick, exposure,
  });

  // 规格梯队：本端口公差 + 场景中其它端口公差（演示“只够较宽规格”）。
  const specTiers = [...scenario.ports.values()]
    .map((p) => ({ port: p.id, tolerance: p.tolerance, stable: p.stable }))
    .sort((a, b) => a.tolerance - b.tolerance);
  const specsSatisfiedAtLanding = specTiers.filter((s) => uAtLanding <= s.tolerance);
  const specsNotSatisfied = specTiers.filter((s) => uAtLanding > s.tolerance);

  const plannedAssessment = assessPropagation({
    scenario, portId: stationKey, refId: refKey, tick: plannedTick,
    options: { landedAt: landingTick, exposure },
  });

  const fallback = port.fallback ? scenario.refs.get(port.fallback) : null;
  const fallbackAtLanding = fallback
    ? assessPropagation({ scenario, portId: stationKey, refId: fallback.id, tick: landingTick, exposure })
    : null;

  const narrowBlocked = !earliest.feasible &&
    specsNotSatisfied.some((s) => s.port === stationKey);

  return {
    ref: refKey, station: stationKey,
    releaseTick: Number(releaseTick),
    transportTicks: Number(transportTicks),
    plannedTick: Number(plannedTick),
    landingTick,
    plannedAcceptWouldBeAt: Number(releaseTick) + (scenario.transferTicks ?? 0),
    remainingStableSpan: remaining ? [remaining[0], remaining[1]] : null,
    uncertaintyAtPlanned: uAtPlanned,
    uncertaintyAtLanding: uAtLanding,
    plannedAssessment: summarizeAssessment(plannedAssessment),
    earliestFeasible: earliest.feasible
      ? { feasible: true, tick: earliest.tick, uncertainty: earliest.assessment.uncertainty?.value }
      : { feasible: false, reason: earliest.reason, last: earliest.lastAssessment ? summarizeAssessment(earliest.lastAssessment) : null },
    specsSatisfiedAtLanding: specsSatisfiedAtLanding,
    specsNotSatisfiedAtLanding: specsNotSatisfied,
    narrowSpecCompletion: narrowBlocked ? 'blocked' : (earliest.feasible ? 'possible_at_later_tick' : 'blocked'),
    localFallback: fallbackAtLanding ? {
      ref: fallback.id, feasible: fallbackAtLanding.ok,
      uncertainty: fallbackAtLanding.uncertainty?.value ?? null,
      tolerance: port.tolerance, reasons: fallbackAtLanding.reasons.map((r) => r.code),
    } : null,
    decision: narrowBlocked
      ? (fallbackAtLanding?.ok
        ? `迟到后 ${stationKey} 的更窄规格（公差 ${port.tolerance}）不能用 ${refKey} 宣告完成；可改用本地参考 ${port.fallback}，或重新安排`
        : `迟到后 ${stationKey} 的更窄规格不能完成；请重新安排（当前无可用本地参考）`)
      : `迟到后仍可在 t=${earliest.feasible ? earliest.tick : '?'} 完成 ${stationKey} 规格校准`,
  };
}

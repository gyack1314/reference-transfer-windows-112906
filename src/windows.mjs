// 校准传播判定：窗口交集、许可方向、不确定度预算、隔离状态。
//
// 方向性（不可违反）：
//   参考器(reference) -> 卸货站设备(port) 才是合法传播方向。
//   旧设备公差宽（errorMax 大）不代表它是参考器；不能把已被校准的站设备
//   反过来当作参考器去给另一站出证，也不能形成 R -> A(设备) -> B 的反向链。
//
// 窗口规则（README：sample 不是必然有效校准，必须同一窗口及许可方向）：
//   1) 采样时刻 t 必须在端口预约窗口 port.window 内；
//   2) t 必须在端口设备真实稳定期 port.stable 内；
//   3) t 必须在参考器自身稳定/记录区间 ref.stableSpan 内；
//   4) 两个测点真实稳定期必须有交集且采样点落在交集中：
//      overlap(port.stable, ref.stableSpan) 非空且包含 t；
//   5) 参考器在 t 的漂移上界 U(t) <= port.tolerance（公差）；
//   6) 证据所在时段未被代次变化隔离（quarantine 覆盖）。

import { containsTick, intersectSpans, spanLabel } from './time.mjs';
import { referenceUncertainty } from './drift.mjs';

export const REJECT = Object.freeze({
  UNKNOWN_PORT: 'UNKNOWN_PORT',
  UNKNOWN_REFERENCE: 'UNKNOWN_REFERENCE',
  DIRECTION_FORBIDDEN: 'DIRECTION_FORBIDDEN',
  OUTSIDE_APPOINTMENT_WINDOW: 'OUTSIDE_APPOINTMENT_WINDOW',
  OUTSIDE_PORT_STABLE: 'OUTSIDE_PORT_STABLE',
  OUTSIDE_REF_STABLE: 'OUTSIDE_REF_STABLE',
  NO_STABLE_OVERLAP: 'NO_STABLE_OVERLAP',
  REF_NOT_IN_VALID_WINDOW: 'REF_NOT_IN_VALID_WINDOW',
  UNCERTAINTY_EXCEEDS_TOLERANCE: 'UNCERTAINTY_EXCEEDS_TOLERANCE',
  QUARANTINED_SEGMENT: 'QUARANTINED_SEGMENT',
  NOT_LANDED: 'NOT_LANDED',
});

/**
 * 两个测点真实稳定期的交集。
 * 端口用 port.stable；参考器用 ref.stableSpan（recorded 的内部记录跨度 /
 * fixed 的 valid 窗口）。
 */
export function stableOverlap(port, ref) {
  if (!port?.stable || !ref?.stableSpan) return null;
  return intersectSpans(port.stable, ref.stableSpan);
}

/** 区间是否被任意隔离段覆盖（闭区间按 tick 判定）。 */
export function findQuarantineAt(quarantine = [], refId, tick) {
  return quarantine.find((q) => q.ref === refId &&
    Number(tick) >= q.fromTick && Number(tick) <= q.toTick) ?? null;
}

/**
 * 评估一次 sample / 试读所代表的校准传播是否可出具资格。
 *
 * @param {object} args
 * @param {object} args.scenario 规范化场景
 * @param {string} args.portId 卸货站/设备 id
 * @param {string} args.refId 参考器 id（必须是 references 中的参考器）
 * @param {number} args.tick 采样时刻
 * @param {Array} [args.quarantine] 当前隔离列表
 * @param {{exposure?:Array, extraLegs?:Array, landedAt?:number|null}} [args.options]
 *        landedAt 为参考器在该站落地确认时刻；提供时要求 tick >= landedAt。
 * @returns {{ok:boolean, decision:'issued'|'rejected', reasons:Array<object>,
 *            checks:object, uncertainty:object|null, overlap:Array|null}}
 */
export function assessPropagation({ scenario, portId, refId, tick, quarantine = [], options = {} }) {
  const reasons = [];
  const t = Number(tick);
  const port = scenario.ports.get(String(portId));
  const ref = scenario.refs.get(String(refId));

  if (!port) {
    return {
      ok: false, decision: 'rejected',
      reasons: [{ code: REJECT.UNKNOWN_PORT, message: `未知端口/卸货站：${portId}` }],
      checks: {}, uncertainty: null, overlap: null,
    };
  }
  if (!ref) {
    // 关键方向性检查：若 refId 恰好是一个端口/设备，说明有人试图把设备当参考器。
    const asDevice = scenario.ports.get(String(refId));
    if (asDevice) {
      return {
        ok: false, decision: 'rejected',
        reasons: [{
          code: REJECT.DIRECTION_FORBIDDEN,
          message: `方向不合法：${refId} 是待校准设备/卸货站（公差 ${asDevice.tolerance}），` +
            '宽公差旧设备不能反过来充当参考器为其他站出证；只允许 参考器 → 设备。',
          detail: { attemptedDevice: refId, deviceTolerance: asDevice.tolerance },
        }],
        checks: {}, uncertainty: null, overlap: null,
      };
    }
    return {
      ok: false, decision: 'rejected',
      reasons: [{ code: REJECT.UNKNOWN_REFERENCE, message: `未知参考器：${refId}` }],
      checks: {}, uncertainty: null, overlap: null,
    };
  }

  // 落地确认：交接运输完成并 accept 之后才能在该站测量。
  if (options.landedAt != null && t < Number(options.landedAt)) {
    reasons.push({
      code: REJECT.NOT_LANDED,
      message: `t=${t} 早于参考器 ${ref.id} 在 ${port.id} 的落地确认时刻 ${options.landedAt}（运输未完成/未 accept）`,
      detail: { tick: t, landedAt: Number(options.landedAt) },
    });
  }

  // 同一窗口（预约窗口）。
  const inWindow = containsTick(port.window, t);
  if (!inWindow) {
    reasons.push({
      code: REJECT.OUTSIDE_APPOINTMENT_WINDOW,
      message: `采样时刻 t=${t} 不在 ${port.id} 预约窗口 ${spanLabel(port.window)} 内`,
      detail: { tick: t, window: port.window },
    });
  }

  // 端口设备真实稳定期。
  const inPortStable = containsTick(port.stable, t);
  if (!inPortStable) {
    reasons.push({
      code: REJECT.OUTSIDE_PORT_STABLE,
      message: `t=${t} 不在 ${port.id} 设备真实稳定期 ${spanLabel(port.stable)} 内`,
      detail: { tick: t, stable: port.stable },
    });
  }

  // 参考器自身稳定/记录区间。
  const inRefStable = ref.stableSpan ? containsTick(ref.stableSpan, t) : true;
  if (!inRefStable) {
    reasons.push({
      code: REJECT.OUTSIDE_REF_STABLE,
      message: `t=${t} 不在参考器 ${ref.id} 的稳定/记录区间 ${spanLabel(ref.stableSpan)} 内`,
      detail: { tick: t, refStableSpan: ref.stableSpan },
    });
  }

  // 两个测点真实稳定期交集，且采样点在交集中。
  const overlap = stableOverlap(port, ref);
  if (!overlap) {
    reasons.push({
      code: REJECT.NO_STABLE_OVERLAP,
      message: `${port.id} 稳定期 ${spanLabel(port.stable)} 与参考器 ${ref.id} 稳定期 ${spanLabel(ref.stableSpan)} 无交集，不能传播结果`,
      detail: { portStable: port.stable, refStableSpan: ref.stableSpan },
    });
  } else if (!containsTick(overlap, t)) {
    reasons.push({
      code: REJECT.NO_STABLE_OVERLAP,
      message: `t=${t} 不在两测点稳定期交集 ${spanLabel(overlap)} 内`,
      detail: { overlap, tick: t },
    });
  }

  // 不确定度预算（实际温度档与持续时间累计；Q 用固定误差与自身 valid）。
  const u = referenceUncertainty(ref, t, { exposure: options.exposure, extraLegs: options.extraLegs });
  if (!u.available) {
    reasons.push({
      code: REJECT.REF_NOT_IN_VALID_WINDOW,
      message: `本地参考 ${ref.id} 的固定误差只在自身稳定窗口 ${spanLabel(ref.stableSpan)} 内可解释，t=${t} 越界`,
      detail: { tick: t, valid: ref.stableSpan },
    });
  } else if (u.value > port.tolerance) {
    reasons.push({
      code: REJECT.UNCERTAINTY_EXCEEDS_TOLERANCE,
      message: `参考器 ${ref.id} 在 t=${t} 的漂移上界 U=${u.value} 超过 ${port.id} 规格公差 ${port.tolerance}` +
        `（余量 ${port.tolerance - u.value}）；同一读数可证明宽规格站，不能用于更窄公差站`,
      detail: { tick: t, uncertainty: u.value, tolerance: port.tolerance, margin: port.tolerance - u.value },
    });
  }

  // 代次变化隔离。
  const quar = findQuarantineAt(quarantine, ref.id, t);
  if (quar) {
    reasons.push({
      code: REJECT.QUARANTINED_SEGMENT,
      message: `t=${t} 落在参考器 ${ref.id} 被隔离的时段 [${quar.fromTick},${quar.toTick}]：${quar.reason}`,
      detail: { quarantineId: quar.id, reason: quar.reason },
    });
  }

  const ok = reasons.length === 0;
  return {
    ok,
    decision: ok ? 'issued' : 'rejected',
    reasons,
    overlap,
    uncertainty: u.available ? { value: u.value, basis: ref.kind, breakdown: u.breakdown, uncoveredDuration: u.uncoveredDuration } : null,
    checks: {
      direction: 'reference->port',
      refKind: ref.kind,
      inAppointmentWindow: inWindow,
      inPortStable: inPortStable,
      inRefStable: inRefStable,
      stableOverlap: overlap,
      uncertaintyWithinTolerance: u.available ? u.value <= port.tolerance : false,
      notQuarantined: !quar,
      landed: options.landedAt == null ? null : t >= Number(options.landedAt),
    },
  };
}

/**
 * 纯方向性兼容矩阵：判断 ref 能否在 tick 为 port 出证（不考虑隔离/落地，
 * 供“兼容性是方向性的”查询与解释使用）。
 */
export function directionalCompatibility(scenario, refId, portId, tick) {
  const ref = scenario.refs.get(String(refId));
  const port = scenario.ports.get(String(portId));
  if (!ref) return { compatible: false, code: REJECT.UNKNOWN_REFERENCE };
  if (!port) return { compatible: false, code: REJECT.UNKNOWN_PORT };
  const overlap = stableOverlap(port, ref);
  const u = referenceUncertainty(ref, Number(tick));
  const windowOk = containsTick(port.window, Number(tick)) && containsTick(port.stable, Number(tick));
  const overlapOk = overlap && containsTick(overlap, Number(tick));
  const budgetOk = u.available && u.value <= port.tolerance;
  return {
    compatible: Boolean(windowOk && overlapOk && budgetOk),
    direction: 'reference->port',
    refId: ref.id, portId: port.id, tick: Number(tick),
    overlap, uncertainty: u.available ? u.value : null, tolerance: port.tolerance,
    checks: { windowOk, overlapOk, budgetOk, refAvailable: u.available },
  };
}

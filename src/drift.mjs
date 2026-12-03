// 参考器不确定度（漂移上界）累计。
//
// recorded 参考器（带内部温度履历）：
//   U(t) = baseError + ratePerTick * Σ （温度档每 tick 漂移上界 × 该档持续时长）
//  exposure 分段按实际温度档累计；未被 exposure 覆盖的时段【不能假定阴凉】，
//  按 profiles 中最大的每 tick 上界保守计费（漂移上界语义）。
//  运输时段只要落在同一条内部履历时间轴上就自然计入暴露；
//  若调用方追加了运输腿（extraLegs），其时长按指定档（缺省取最大档）追加。
//
// fixed 参考器（如本地 Q）：不做温度累计，U(t) = baseError（固定误差），
//  且仅在自身稳定/有效区间 stableSpan 内可用。

import { overlapDuration } from './time.mjs';

export function maxProfileBound(ref) {
  const bounds = Object.values(ref.profiles ?? {}).map(Number);
  if (bounds.length === 0) return 0;
  return Math.max(...bounds);
}

export function profileBound(ref, profile) {
  if (profile == null) return maxProfileBound(ref);
  if (!Object.prototype.hasOwnProperty.call(ref.profiles, profile)) {
    // 履历引用了未定义档位：不能当作 0（阴凉），按最大上界处理并标记。
    return maxProfileBound(ref);
  }
  return Number(ref.profiles[profile]);
}

/**
 * 计算 recorded 参考器在时刻 tick 的漂移上界。
 * @param {object} ref 规范化参考器
 * @param {number} tick 采样时刻
 * @param {{exposure?:Array, extraLegs?:Array<{duration:number,profile?:string}>}} [opts]
 *        exposure 可覆盖 ref.exposure（如 control.shaded 反事实）；
 *        extraLegs 为时间轴之外追加的运输暴露腿。
 * @returns {{value:number, baseError:number, ratePerTick:number, breakdown:Array, uncoveredDuration:number, extra:Array}}
 */
export function driftUpperBound(ref, tick, opts = {}) {
  if (ref.kind === 'fixed') {
    return {
      value: ref.baseError,
      baseError: ref.baseError,
      ratePerTick: 1,
      breakdown: [{ kind: 'fixed', duration: null, profile: null, bound: ref.baseError, contribution: ref.baseError }],
      uncoveredDuration: 0,
      extra: [],
    };
  }

  const exposure = opts.exposure ?? ref.exposure ?? [];
  const rate = Number(ref.ratePerTick ?? 1);
  const horizon = Number(tick);
  const breakdown = [];
  let drift = 0;
  let covered = 0;

  for (const seg of exposure) {
    const duration = overlapDuration(seg.span, horizon);
    if (duration <= 0) continue;
    const known = Object.prototype.hasOwnProperty.call(ref.profiles ?? {}, seg.profile);
    const bound = profileBound(ref, seg.profile);
    const contribution = duration * bound * rate;
    drift += contribution;
    covered += duration;
    breakdown.push({
      kind: 'exposure',
      span: seg.span,
      profile: seg.profile,
      profileKnown: known,
      duration,
      bound,
      rate,
      contribution,
    });
  }

  // 未覆盖时长：从履历原点 0 到 horizon 的总时长减去已覆盖部分。
  const horizonDuration = Math.max(0, horizon);
  const uncoveredDuration = Math.max(0, horizonDuration - covered);
  if (uncoveredDuration > 0) {
    const bound = maxProfileBound(ref);
    const contribution = uncoveredDuration * bound * rate;
    drift += contribution;
    breakdown.push({
      kind: 'uncovered-gap',
      span: [0, horizon],
      profile: null,
      profileKnown: false,
      duration: uncoveredDuration,
      bound,
      rate,
      contribution,
      note: 'exposure 未列时段不可假定阴凉，按最大漂移上界保守累计',
    });
  }

  const extra = [];
  for (const leg of opts.extraLegs ?? []) {
    const duration = Math.max(0, Number(leg.duration ?? 0));
    if (duration <= 0) continue;
    const bound = profileBound(ref, leg.profile ?? ref.transportProfile ?? null);
    const contribution = duration * bound * rate;
    drift += contribution;
    extra.push({ duration, profile: leg.profile ?? ref.transportProfile ?? null, bound, contribution });
    breakdown.push({ kind: 'transport-leg', duration, profile: leg.profile ?? null, bound, rate, contribution });
  }

  const value = ref.baseError + drift;
  return { value, baseError: ref.baseError, ratePerTick: rate, breakdown, uncoveredDuration, extra };
}

/**
 * 参考器在 tick 时刻的可用不确定度与稳定区间状态。
 * fixed 参考器在 stableSpan 之外不可用（返回 null 语义由调用方判定）。
 */
export function referenceUncertainty(ref, tick, opts = {}) {
  if (ref.kind === 'fixed' && ref.stableSpan && !tickIn(ref.stableSpan, tick)) {
    return { available: false, value: null, reason: 'REF_OUTSIDE_VALID_WINDOW', ...driftUpperBound(ref, tick, opts) };
  }
  const d = driftUpperBound(ref, tick, opts);
  return { available: true, value: d.value, ...d };
}

function tickIn(span, tick) {
  return Number(tick) >= span[0] && Number(tick) <= span[1];
}

/** 单调漂移在区间末端的上界（用于排程扫描）。 */
export function uncertaintyAtEnd(ref, span, opts = {}) {
  return driftUpperBound(ref, span[1], opts).value;
}

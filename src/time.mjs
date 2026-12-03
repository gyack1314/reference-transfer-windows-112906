// 整数 tick 时间与区间工具。
//
// 约定（全项目一致）：
//  - 区间写成 [start, end]，start/end 均为整数 tick。
//  - 判定某个采样时刻 t 是否落在窗口/稳定期/有效期内时，端点闭区间：
//    start <= t <= end（窗口是预约与稳定的离散时刻范围）。
//  - 漂移“持续时间累计”按连续时长积分：区间 [s,e] 的时长为 e - s，
//    与累计视野 [0,t] 取重叠长度，相邻分段共用端点不会重复计费。
//    例如 [0,1] 与 [1,8] 两段的时长分别是 1 与 7。

export function isSpan(value) {
  return Array.isArray(value) && value.length === 2 &&
    Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1])) &&
    Number(value[0]) <= Number(value[1]);
}

export function normalizeSpan(value, fallback = [0, 0]) {
  if (value == null) return [...fallback];
  if (!isSpan(value)) {
    throw new Error(`区间应为 [start,end]，收到 ${JSON.stringify(value)}`);
  }
  return [Number(value[0]), Number(value[1])];
}

/** 时刻 t 是否属于闭区间 [start,end]。 */
export function containsTick(span, tick) {
  const [s, e] = span;
  return Number(tick) >= s && Number(tick) <= e;
}

/** 两个闭区间的交集（闭区间）；无交集返回 null。 */
export function intersectSpans(a, b) {
  if (!a || !b) return null;
  const s = Math.max(a[0], b[0]);
  const e = Math.min(a[1], b[1]);
  return s <= e ? [s, e] : null;
}

/** 闭区间覆盖的整数 tick 集合（含两端）。 */
export function ticksInSpan(span) {
  const [s, e] = span;
  const out = [];
  for (let t = s; t <= e; t += 1) out.push(t);
  return out;
}

/**
 * 区间 [s,e] 与累计视野 [0, horizon] 的重叠时长（连续单位）。
 * horizon 为采样时刻（整数 tick 的瞬时点）。
 */
export function overlapDuration(span, horizon) {
  const [s, e] = span;
  const lo = Math.max(s, 0);
  const hi = Math.min(e, Number(horizon));
  return Math.max(0, hi - lo);
}

/** 闭区间长度（end - start），即漂移积分用的持续单位。 */
export function spanDuration(span) {
  return span[1] - span[0];
}

/** 在一组分段中找到覆盖时刻 t（闭端点）的分段索引；找不到返回 -1。 */
export function findSegmentAt(segments, tick, spanKey = 'span') {
  for (let i = 0; i < segments.length; i += 1) {
    if (containsTick(segments[i][spanKey] ?? segments[i].span, tick)) return i;
  }
  return -1;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** 把 tick 列表格式化为紧凑区间串，如 [0,3]。 */
export function spanLabel(span) {
  return span ? `[${span[0]},${span[1]}]` : '∅';
}

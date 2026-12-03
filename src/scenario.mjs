// 资料载入与规范化。
//
// 支持两种外层形态：
//  1) 种子 case.json 的形态：{ reference, stations:{...}, fallbacks:{...},
//     transferTicks, events, control }；
//  2) 新合成项目形态：{ references:[...], ports:[...], fallbacks:[...],
//     appointments:[...], checkpoints:[...], ... }。
//
// 载入只做结构校验与字段别名归一，不做计量判定（判定在 drift/windows/engine）。

import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isSpan, normalizeSpan } from './time.mjs';

export class ScenarioError extends Error {
  constructor(message, { field, cause } = {}) {
    super(message, { cause });
    this.name = 'ScenarioError';
    if (field) this.field = field;
  }
}

const num = (value, fallback = 0) => {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new ScenarioError(`应为数值，收到 ${JSON.stringify(value)}`);
  return n;
};

function asMapOrArray(value, keyLabel) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') {
    return Object.entries(value).map(([id, item]) => ({ id, ...(item && typeof item === 'object' ? item : {}) }));
  }
  throw new ScenarioError(`${keyLabel} 应为对象映射或数组`);
}

function normalizeReference(raw, { fallback = false, index = 0 } = {}) {
  if (raw == null || typeof raw !== 'object') {
    throw new ScenarioError(`参考器 #${index} 应为对象`);
  }
  const id = raw.id ?? raw.ref ?? (fallback ? `Q${index + 1}` : `R${index + 1}`);
  const hasExposure = Array.isArray(raw.exposure) && raw.exposure.length > 0;
  const kind = raw.kind ?? (hasExposure || raw.profiles ? 'recorded' : 'fixed');
  const profiles = {};
  for (const [grade, bound] of Object.entries(raw.profiles ?? {})) {
    profiles[grade] = num(bound, 0);
  }
  const exposure = (raw.exposure ?? []).map((seg, i) => {
    if (!seg || !isSpan(seg.span)) {
      throw new ScenarioError(`参考器 ${id} 的 exposure[${i}].span 必须是 [start,end]`);
    }
    const profile = seg.profile ?? seg.grade;
    if (profile == null) throw new ScenarioError(`参考器 ${id} 的 exposure[${i}] 缺少 profile 温度档`);
    return { span: normalizeSpan(seg.span), profile: String(profile), note: seg.note ?? null };
  });
  const stableSpan = raw.maxStableSpan ?? raw.stableSpan ?? raw.stable ?? raw.valid ?? null;
  if (stableSpan != null && !isSpan(stableSpan)) {
    throw new ScenarioError(`参考器 ${id} 的稳定/有效区间必须是 [start,end]`);
  }
  return {
    id: String(id),
    kind, // recorded：带内部温度履历，漂移上界随暴露累计；fixed：本地固定误差参考
    generation: num(raw.generation ?? raw.boot, 0), // 代次（种子字段名 boot）
    baseError: num(raw.baseError ?? raw.fixedError ?? raw.error ?? 0),
    ratePerTick: num(raw.ratePerTick, 1),
    stableSpan: stableSpan == null ? null : normalizeSpan(stableSpan),
    profiles,
    exposure,
    home: raw.home ?? raw.station ?? null, // 固定参考器的驻场端口
    transportProfile: raw.transportProfile ?? null,
    note: raw.note ?? null,
    fallback: Boolean(fallback || raw.fallback),
  };
}

function normalizePort(raw, index = 0) {
  if (raw == null || typeof raw !== 'object') throw new ScenarioError(`端口/卸货站 #${index} 应为对象`);
  const id = raw.id ?? raw.station ?? `P${index + 1}`;
  const windowSpan = raw.window ?? raw.appointmentWindow ?? raw.scheduleWindow;
  const stableSpan = raw.stable ?? raw.stableWindow ?? raw.trueStable;
  if (windowSpan == null && stableSpan == null) {
    throw new ScenarioError(`端口 ${id} 缺少 window/stable 区间`);
  }
  const window = normalizeSpan(windowSpan ?? stableSpan, [0, 0]);
  const stable = normalizeSpan(stableSpan ?? windowSpan, window);
  return {
    id: String(id),
    name: raw.name ?? raw.label ?? `卸货站 ${id}`,
    tolerance: num(raw.errorMax ?? raw.tolerance ?? raw.errorBound ?? raw.spec, NaN),
    window, // 预约/测点窗口
    stable, // 真实稳定期
    fallback: raw.fallback ?? raw.localRef ?? null, // 本地已有参考器 id
    initialRef: raw.initialRef ?? raw.ref ?? null, // 初始驻场共享参考器
    note: raw.note ?? null,
  };
}

function normalizeAppointment(raw, index, ports) {
  if (raw == null || typeof raw !== 'object') throw new ScenarioError(`预约 #${index} 应为对象`);
  const port = raw.port ?? raw.station ?? raw.stationId;
  if (port == null) throw new ScenarioError(`预约 #${index} 缺少 port/station`);
  if (!ports.has(String(port))) throw new ScenarioError(`预约引用了未知端口 ${port}`);
  const requestedTick = raw.requestedTick ?? raw.tick ?? raw.requestAt ?? null;
  const workTick = raw.workTick ?? raw.sampleTick ?? raw.intentTick ?? requestedTick;
  const window = raw.window ? normalizeSpan(raw.window) : ports.get(String(port)).window;
  return {
    id: String(raw.id ?? raw.appointmentId ?? `APP-${port}-${index}`),
    port: String(port),
    ref: raw.ref ?? raw.reference ?? null,
    requestedTick: requestedTick == null ? null : num(requestedTick),
    workTick: workTick == null ? null : num(workTick),
    window,
    transportTicks: raw.transportTicks == null ? null : num(raw.transportTicks),
    transportProfile: raw.transportProfile ?? null,
    note: raw.note ?? null,
  };
}

function normalizeCheckpoint(raw, index) {
  if (raw == null || typeof raw !== 'object') throw new ScenarioError(`检查点 #${index} 应为对象`);
  return {
    id: String(raw.id ?? `CP-${index + 1}`),
    port: raw.port ?? raw.station ?? null,
    ref: raw.ref ?? raw.reference ?? null,
    tick: num(raw.tick ?? raw.at),
    generation: raw.generation ?? raw.boot ?? null,
    observedValue: raw.value ?? raw.reading ?? null,
    independent: raw.independent ?? true,
    note: raw.note ?? null,
  };
}

/** 从种子事件里推导预约（request 事件）与意图采样时刻（同站同参考的后续 sample）。 */
function deriveAppointmentsFromEvents(events, ports, refs) {
  const apps = [];
  events.forEach((event, i) => {
    if (!Array.isArray(event) || event[0] !== 'request') return;
    const [, station, ref, tick] = event;
    if (!ports.has(String(station))) return;
    let intentTick = null;
    for (let j = i + 1; j < events.length; j += 1) {
      const e = events[j];
      if (Array.isArray(e) && e[0] === 'sample' && String(e[1]) === String(station) && String(e[2]) === String(ref)) {
        intentTick = Number(e[3]);
        break;
      }
    }
    apps.push({
      id: `APP-${station}-RQ-${tick}`,
      port: String(station),
      ref: ref == null ? ports.get(String(station)).initialRef : String(ref),
      requestedTick: Number(tick),
      workTick: intentTick ?? Number(tick),
      window: ports.get(String(station)).window,
      transportTicks: null,
      transportProfile: null,
      note: '由 events 中的 request 推导',
    });
  });
  return apps;
}

/**
 * 规范化一个场景对象。不修改入参。
 * @param {object} raw 场景 JSON 对象
 * @param {{source?:string}} [meta]
 */
export function normalizeScenario(raw, meta = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScenarioError('场景资料应为 JSON 对象');
  }
  const source = meta.source ?? raw.__source ?? null;

  // ---- 参考器：单数 reference / 复数 references / fallbacks 映射或数组 ----
  const refs = new Map();
  const addRef = (r, opts) => {
    const ref = normalizeReference(r, opts);
    if (refs.has(ref.id)) throw new ScenarioError(`参考器 id 重复：${ref.id}`);
    refs.set(ref.id, ref);
  };
  if (raw.reference != null) addRef(raw.reference);
  for (const r of asMapOrArray(raw.references, 'references')) addRef(r);
  for (const r of asMapOrArray(raw.fallbacks, 'fallbacks')) addRef(r, { fallback: true });

  // ---- 端口/卸货站 ----
  const ports = new Map();
  for (const [i, p] of asMapOrArray(raw.stations ?? raw.ports, 'stations/ports').entries()) {
    const port = normalizePort(p, i);
    if (ports.has(port.id)) throw new ScenarioError(`端口 id 重复：${port.id}`);
    ports.set(port.id, port);
  }
  if (ports.size === 0) throw new ScenarioError('场景至少需要一个 stations/ports 端口');

  // 端口引用的 fallback / initialRef 必须存在（允许稍后由 events 补？这里严格检查）
  for (const port of ports.values()) {
    if (port.fallback && !refs.has(port.fallback)) {
      throw new ScenarioError(`端口 ${port.id} 引用了不存在的本地参考 ${port.fallback}`);
    }
    if (port.initialRef && !refs.has(port.initialRef)) {
      throw new ScenarioError(`端口 ${port.id} 引用了不存在的初始参考 ${port.initialRef}`);
    }
  }

  // ---- 事件脚本（原样保留，元素为数组或对象两种写法都接受）----
  const events = Array.isArray(raw.events) ? raw.events.map((e, i) => {
    if (Array.isArray(e)) return [...e];
    if (e && typeof e === 'object' && e.kind) {
      return [e.kind, e.ref ?? e.station ?? e.port, e.station ?? e.port ?? e.ref, e.tick];
    }
    throw new ScenarioError(`events[${i}] 应为事件数组或带 kind 的对象`);
  }) : [];

  // ---- 预约：显式 appointments 优先，否则从 request 事件推导 ----
  let appointments;
  if (raw.appointments != null) {
    appointments = asMapOrArray(raw.appointments, 'appointments')
      .map((a, i) => normalizeAppointment(a, i, ports));
  } else {
    appointments = deriveAppointmentsFromEvents(events, ports, refs);
  }
  for (const app of appointments) {
    if (app.ref && !refs.has(app.ref)) {
      throw new ScenarioError(`预约 ${app.id} 引用了不存在的参考器 ${app.ref}`);
    }
  }

  const checkpoints = Array.isArray(raw.checkpoints)
    ? raw.checkpoints.map((c, i) => normalizeCheckpoint(c, i))
    : [];

  const transferTicks = num(raw.transferTicks ?? raw.transportTicks ?? raw.transfer, 0);
  if (transferTicks < 0) throw new ScenarioError('transferTicks 不能为负');

  return {
    schema: 'caltransfer-scenario/v1',
    source,
    title: raw.title ?? raw.name ?? null,
    description: raw.description ?? null,
    transferTicks,
    refs,
    ports,
    appointments,
    checkpoints,
    events,
    control: raw.control ?? null,
    meta: raw.meta ?? {},
  };
}

/** 从文件路径或对象载入场景。 */
export async function loadScenario(input) {
  if (typeof input === 'string' || input instanceof URL) {
    const path = input instanceof URL ? fileURLToPath(input) : input;
    let text;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      throw new ScenarioError(`无法读取场景文件 ${path}：${error.message}`, { cause: error });
    }
    if (!text.trim()) throw new ScenarioError(`场景文件为空：${path}`);
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new ScenarioError(`${path}：JSON 解析失败：${error.message}`, { cause: error });
    }
    return normalizeScenario(raw, { source: path });
  }
  return normalizeScenario(structuredClone(input), { source: input?.__source ?? null });
}

/** 同步载入（CLI 小工具用）。 */
export function loadScenarioSync(input) {
  if (typeof input === 'string' || input instanceof URL) {
    const path = input instanceof URL ? fileURLToPath(input) : input;
    const text = readFileSync(path, 'utf8');
    return normalizeScenario(JSON.parse(text), { source: path });
  }
  return normalizeScenario(structuredClone(input), { source: input?.__source ?? null });
}

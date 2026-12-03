// 有状态的校准移交管理机。
//
// CalibrationManager 载入规范化场景后，可以：
//   - applyEvent / replay：回放 case.json 的事件脚本；
//   - accept / release：交接与落地确认（强制运输时长）；
//   - request：预约申请并即时排程；
//   - sample：实际核验一次校准传播，出具资格或记录拒绝原因；
//   - trialRead：接受试读（可携带参考器自报代次），发现中途变化时隔离整段；
//   - lookup：按【原实际时间与设备】查询已记录校准（ append-only，不随现状重释）；
//   - queryEvidence：按移交段独立查询全部确证（含被隔离段）。
//
// 关键不变量：
//   * 资格记录只追加、不修改；隔离只影响“能否新出具/查询时标记”，
//     旧站已记下的区间仍可独立查询（记录上保留 quarantine 状态快照）。
//   * 隔离按参考器的 custody 段（一次 accept 到下一次 release/段末）切分。

import { assessPropagation, findQuarantineAt } from './windows.mjs';
import { buildHandoverChain } from './schedule.mjs';
import { containsTick } from './time.mjs';
import { createIdGen } from './ids.mjs';

export class CalibrationManager {
  constructor(scenario, options = {}) {
    this.scenario = scenario;
    this.options = options; // { exposureOverride, transportOverride, ... }
    this.id = createIdGen(4);
    this.operations = [];
    this.records = [];        // 已出具资格（append-only）
    this.samples = [];        // 全部 sample 评估（含拒绝）
    this.trialReads = [];
    this.quarantine = [];     // 隔离段
    this.custody = new Map(); // refId -> { station, segmentId, acceptedTick, landingTick, open }
    this.segments = [];
    this.requests = [];
    this._segSeq = 0;
  }

  // ---------- 基础查询 ----------

  port(id) { return this.scenario.ports.get(String(id)); }
  ref(id) { return this.scenario.refs.get(String(id)); }

  /** 重建/刷新移交链视图（用于事件回放后的段定位）。 */
  chain(overrides = {}) {
    return buildHandoverChain(this.scenario, {
      transportTicksOverride: overrides.transportTicks ?? this.options.transportOverride ?? null,
    });
  }

  currentCustody(refId) {
    return this.custody.get(String(refId)) ?? null;
  }

  // ---------- 操作 ----------

  /**
   * 接受交接 / 落地确认。
   * @param {object} op {ref, station, tick, releaseTick?, transportTicks?}
   * 若提供 releaseTick，则按 releaseTick + transportTicks 校验运输耗时；
   * 否则沿用场景事件链中最近一次 release（回放时由 applyEvent 传入）。
   */
  accept({ ref: refId, station, tick, releaseTick = null, transportTicks = null, source = 'api' }) {
    const ref = this.ref(refId);
    const port = this.port(station);
    if (!ref) throw new Error(`accept：未知参考器 ${refId}`);
    if (!port) throw new Error(`accept：未知端口 ${station}`);
    const t = Number(tick);
    const transport = transportTicks ?? this.options.transportOverride ?? this.scenario.transferTicks ?? 0;

    let effectiveRelease = releaseTick;
    let transportValid = true;
    let violation = null;
    if (effectiveRelease == null) {
      const cur = this.custody.get(ref.id);
      // 事件回放路径下 release 已更新 custody；API 直调时取最近操作记录。
      const rel = [...this.operations].reverse().find(
        (o) => o.kind === 'release' && o.ref === ref.id,
      );
      if (rel) effectiveRelease = rel.tick;
      if (cur && cur.open && cur.station !== port.id) {
        // 未释放就 accept 到别处：拒绝（必须先 release）。
        violation = { code: 'MISSING_RELEASE', message: `${ref.id} 仍在 ${cur.station} 驻场，需先 release 再移交` };
      }
    }
    let landingTick = t;
    if (effectiveRelease != null) {
      const delta = t - Number(effectiveRelease);
      if (delta < transport) {
        transportValid = false;
        violation = {
          code: 'TRANSPORT_NOT_ELAPSED',
          message: `运输时间不足：release@${effectiveRelease} + transport ${transport} => 最早 accept@${Number(effectiveRelease) + transport}，实际 accept@${t}（Δ=${delta}）`,
          releaseTick: Number(effectiveRelease), transport, delta,
          earliestAccept: Number(effectiveRelease) + transport,
        };
      }
      landingTick = Math.max(t, Number(effectiveRelease) + transport);
    }

    // 关闭旧段
    const old = this.custody.get(ref.id);
    if (old?.open) {
      const seg = this.segments.find((s) => s.id === old.segmentId);
      if (seg) seg.endTick = t;
      old.open = false;
    }

    this._segSeq += 1;
    const segment = {
      id: `SEG-${ref.id}-${this._segSeq}`,
      ref: ref.id, station: port.id,
      startTick: t, landingTick, endTick: null,
      initial: effectiveRelease == null && !old,
      transport: effectiveRelease != null ? { releaseTick: Number(effectiveRelease), transportTicks: transport, delta: t - Number(effectiveRelease), valid: transportValid } : null,
      source,
    };
    this.segments.push(segment);
    this.custody.set(ref.id, { ref: ref.id, station: port.id, segmentId: segment.id, acceptedTick: t, landingTick, open: true });

    const op = { seq: this.operations.length + 1, kind: 'accept', ref: ref.id, station: port.id, tick: t,
      landingTick, transportValid, violation, segmentId: segment.id, source };
    this.operations.push(op);
    return op;
  }

  /** 释放参考器（离开当前站，开始运输）。 */
  release({ ref: refId, station, tick, source = 'api' }) {
    const ref = this.ref(refId);
    const port = this.port(station);
    if (!ref) throw new Error(`release：未知参考器 ${refId}`);
    if (!port) throw new Error(`release：未知端口 ${station}`);
    const t = Number(tick);
    const cur = this.custody.get(ref.id);
    if (cur && cur.station !== port.id) {
      throw new Error(`release：参考器 ${ref.id} 当前在 ${cur.station}，与请求释放站 ${port.id} 不一致`);
    }
    if (cur?.open) {
      const seg = this.segments.find((s) => s.id === cur.segmentId);
      if (seg) seg.endTick = t;
      cur.open = false;
    }
    const op = { seq: this.operations.length + 1, kind: 'release', ref: ref.id, station: port.id, tick: t, source };
    this.operations.push(op);
    return op;
  }

  /** 预约申请：登记并返回该申请在当前状态下的排程初判。 */
  request({ station, ref: refId, tick, appointmentId = null, source = 'api' }) {
    const port = this.port(station);
    const ref = this.ref(refId ?? port?.initialRef ?? port?.fallback);
    if (!port) throw new Error(`request：未知端口 ${station}`);
    if (!ref) throw new Error(`request：未知参考器 ${refId}`);
    const app = {
      id: appointmentId ?? `APP-${port.id}-${tick}-${this.requests.length + 1}`,
      port: port.id, ref: ref.id, requestedTick: Number(tick),
      status: 'registered', atSeq: this.operations.length + 1,
    };
    this.requests.push(app);
    const op = { seq: this.operations.length + 1, kind: 'request', ref: ref.id, station: port.id, tick: Number(tick), appointmentId: app.id, source };
    this.operations.push(op);
    return app;
  }

  /**
   * 实际核验一次采样校准。
   * @param {object} s {station, ref, tick, reading?, expected?, eventIndex?}
   */
  sample({ station, ref: refId, tick, reading = null, expected = null, eventIndex = null }) {
    const port = this.port(station);
    const ref = this.ref(refId);
    const t = Number(tick);

    // 落地约束：若该参考器当前有 open custody 段且属于本站，用其 landingTick。
    let landedAt = null;
    const custody = this.custody.get(String(refId));
    if (custody && custody.station === String(station)) landedAt = custody.landingTick;
    // 固定本地参考器驻场在该端口时不施加运输落地约束。
    if (ref?.kind === 'fixed' && ref.home === String(station)) landedAt = null;
    if (ref?.kind === 'fixed' && !ref.home && port?.fallback === ref.id) landedAt = null;

    const assessment = assessPropagation({
      scenario: this.scenario, portId: station, refId, tick: t,
      quarantine: this.quarantine,
      options: {
        landedAt,
        exposure: this.options.exposureOverride ?? null,
      },
    });

    const sampleRecord = {
      id: this.id('SMP'),
      eventIndex,
      kind: 'sample',
      station: String(station),
      device: String(station), // 卸货站端口上的待校准设备以端口标识
      ref: String(refId),
      refGeneration: ref?.generation ?? null,
      tick: t,
      actualTime: t,
      reading, expected,
      landedAt,
      assessment,
      evaluatedAtSeq: this.operations.length + 1,
    };
    this.samples.push(sampleRecord);

    if (assessment.ok) {
      const qual = {
        id: this.id('QUAL'),
        type: 'calibration-qualification',
        station: sampleRecord.station,
        device: sampleRecord.device,
        ref: sampleRecord.ref,
        refGeneration: sampleRecord.refGeneration,
        tick: t,
        actualTime: t, // 原实际时间，历史查询永远按此解释
        issuedAtSeq: sampleRecord.evaluatedAtSeq,
        uncertainty: assessment.uncertainty.value,
        tolerance: port.tolerance,
        margin: port.tolerance - assessment.uncertainty.value,
        basis: assessment.uncertainty.basis,
        window: {
          appointment: port.window,
          portStable: port.stable,
          refStable: ref?.stableSpan ?? null,
          stableOverlap: assessment.overlap,
          recordedInterval: assessment.overlap ?? [port.stable[0], Math.min(port.stable[1], ref?.stableSpan?.[1] ?? port.stable[1])],
        },
        sampleId: sampleRecord.id,
        status: 'issued',
        quarantineSnapshot: null,
      };
      this.records.push(qual);
      sampleRecord.qualificationId = qual.id;
    } else {
      sampleRecord.status = 'rejected';
    }
    return sampleRecord;
  }

  /**
   * 接受试读。试读携带参考器内部自报代次（boot/generation）。
   * 若与登记代次不一致，判定参考器在中途发生变化：
   * 隔离包含该时刻的 custody 段（整段），段内 R 证据不得再出具；
   * 其它段与其它参考器的确证不受影响、可独立查询。
   */
  trialRead({ station, ref: refId, tick, generation = null, boot = null, value = null, source = 'control' }) {
    const reportedGeneration = generation ?? boot;
    const ref = this.ref(refId);
    const port = this.port(station);
    const t = Number(tick);
    const read = {
      id: this.id('TR'), kind: 'trial-read', station: String(station), ref: String(refId),
      tick: t, reportedGeneration: reportedGeneration == null ? null : Number(reportedGeneration),
      registeredGeneration: ref ? ref.generation : null,
      value, source,
      atSeq: this.operations.length + 1,
    };
    this.trialReads.push(read);

    if (!ref) {
      read.result = 'unknown_reference';
      return read;
    }
    const mismatch = reportedGeneration != null && Number(reportedGeneration) !== Number(ref.generation);
    read.generationMismatch = mismatch;

    if (mismatch) {
      // 定位包含 t 的 custody 段（优先本站本参考器的 open/已关闭段）。
      const seg = this.segments
        .filter((s) => s.ref === ref.id && s.station === String(station))
        .filter((s) => t >= s.startTick && (s.endTick == null || t <= s.endTick))
        .at(-1)
        ?? this.segments.filter((s) => s.ref === ref.id)
          .filter((s) => t >= s.startTick && (s.endTick == null || t <= s.endTick)).at(-1)
        ?? null;

      const fromTick = seg ? seg.startTick : t;
      const toTick = seg ? (seg.endTick ?? this.horizon()) : t;
      const q = {
        id: this.id('QTN'),
        ref: ref.id,
        station: String(station),
        segmentId: seg?.id ?? null,
        fromTick, toTick,
        reason: 'REFERENCE_GENERATION_CHANGE_MIDWAY',
        message: `试读发现参考器 ${ref.id} 内部代次自报 ${read.reportedGeneration}，与登记代次 ${ref.generation} 不一致；` +
          `判定该参考器在移交/驻场中途发生变化，隔离时段 [${fromTick},${toTick}]（段 ${seg?.id ?? '未定位'}）`,
        detectedAtTick: t,
        detectedBy: read.id,
        reportedGeneration: read.reportedGeneration,
        registeredGeneration: ref.generation,
        createdAtSeq: read.atSeq,
      };
      this.quarantine.push(q);
      read.quarantineId = q.id;

      // 把已出具且落在隔离段内的记录打上隔离快照（记录本身保留、可查询，但状态标记 quarantined）。
      for (const qual of this.records) {
        if (qual.ref === ref.id && qual.tick >= q.fromTick && qual.tick <= q.toTick && qual.station === q.station) {
          qual.status = 'quarantined';
          qual.quarantineSnapshot = { id: q.id, reason: q.reason, at: t };
        }
      }
      // 段内尚未评估的 sample 在后续 sample() 时会被 assessPropagation 拦截；
      // 已评估但被拒的样本补充隔离标记。
      for (const smp of this.samples) {
        if (smp.ref === ref.id && smp.tick >= q.fromTick && smp.tick <= q.toTick && smp.station === q.station) {
          smp.quarantinedBy = q.id;
        }
      }
      read.quarantine = q;
    } else {
      read.result = 'generation_consistent';
    }
    return read;
  }

  horizon() {
    let h = 0;
    for (const p of this.scenario.ports.values()) h = Math.max(h, p.window[1], p.stable[1]);
    for (const r of this.scenario.refs.values()) if (r.stableSpan) h = Math.max(h, r.stableSpan[1]);
    return h;
  }

  /** 回放一条事件（数组或对象）。 */
  applyEvent(event, index = null) {
    if (Array.isArray(event)) {
      const [kind, a, b, tick] = event;
      if (kind === 'accept') return this.accept({ ref: a, station: b, tick, source: 'event' });
      if (kind === 'release') return this.release({ ref: a, station: b, tick, source: 'event' });
      // request 元组顺序为 [kind, station, ref, tick]（与 sample 一致）。
      if (kind === 'request') return this.request({ station: a, ref: b, tick, source: 'event' });
      if (kind === 'sample') return this.sample({ station: a, ref: b, tick, eventIndex: index });
      if (kind === 'lookup') return this.lookup(a);
      if (kind === 'trial-read' || kind === 'trial') {
        return this.trialRead({ station: a, ref: b, tick: event[4] ?? tick, generation: event[5] ?? null, source: 'event' });
      }
      throw new Error(`未知事件类型：${kind}`);
    }
    if (event && typeof event === 'object' && event.kind) {
      const k = event.kind;
      if (k === 'accept') return this.accept({ ref: event.ref, station: event.station, tick: event.tick, source: 'event-object' });
      if (k === 'release') return this.release({ ref: event.ref, station: event.station, tick: event.tick, source: 'event-object' });
      if (k === 'request') return this.request({ station: event.station, ref: event.ref, tick: event.tick, source: 'event-object' });
      if (k === 'sample') return this.sample({ station: event.station, ref: event.ref, tick: event.tick, eventIndex: index });
      if (k === 'lookup') return this.lookup(event.station ?? event.id);
      if (k === 'trial-read' || k === 'trial') {
        return this.trialRead({ station: event.station, ref: event.ref, tick: event.tick, generation: event.generation ?? event.boot, source: 'event-object' });
      }
      throw new Error(`未知事件类型：${k}`);
    }
    throw new Error(`无法识别的事件：${JSON.stringify(event)}`);
  }

  replay() {
    this.scenario.events.forEach((e, i) => this.applyEvent(e, i));
    // 独立检查点作为外部确证一并核验：代次不符同样触发段隔离。
    for (const cp of this.scenario.checkpoints ?? []) {
      this.ingestCheckpoint(cp);
    }
    return this;
  }

  /** 载入一个独立检查点（结构见 scenario.checkpoints）。 */
  ingestCheckpoint(cp) {
    if (!cp?.ref || !cp?.port) return null;
    const read = this.trialRead({
      station: cp.port, ref: cp.ref, tick: cp.tick,
      generation: cp.generation, value: cp.observedValue,
      source: `checkpoint:${cp.id}`,
    });
    read.checkpointId = cp.id;
    read.independent = cp.independent ?? true;
    if (cp.generation == null) read.result = 'checkpoint_recorded';
    return read;
  }

  // ---------- 查询 ----------

  /**
   * 按端口查询已记录校准。严格按原实际时间（actualTime=tick）与设备解释，
   * 不使用当前温度/当前代次重新计算。
   */
  lookup(stationId) {
    const id = String(stationId);
    const port = this.port(id);
    const records = this.records
      .filter((q) => q.station === id)
      .sort((a, b) => a.actualTime - b.actualTime);
    const samples = this.samples.filter((s) => s.station === id);
    return {
      station: id,
      portName: port?.name ?? null,
      device: id,
      interpretedBy: 'original-actual-time-and-device',
      records,
      sampleAttempts: samples.map((s) => ({
        id: s.id, ref: s.ref, tick: s.tick, actualTime: s.actualTime,
        status: s.qualificationId ? 'issued' : 'rejected',
        qualificationId: s.qualificationId ?? null,
        reasons: s.assessment.reasons.map((r) => r.code),
        quarantinedBy: s.quarantinedBy ?? null,
      })),
    };
  }

  /** 当前可出具资格（已出具且未被隔离）。 */
  issuableQualifications() {
    return this.records.filter((q) => q.status === 'issued');
  }

  /** 全部确证按移交段分组（含隔离段），支持独立查询。 */
  queryEvidence() {
    const groups = new Map();
    const ensure = (key) => {
      if (!groups.has(key)) groups.set(key, { segment: key, evidences: [], quarantined: false, quarantine: null });
      return groups.get(key);
    };
    for (const seg of this.segments) {
      const g = ensure(seg.id);
      g.segmentId = seg.id;
      g.ref = seg.ref; g.station = seg.station;
      g.range = [seg.startTick, seg.endTick];
      const q = this.quarantine.find((x) => x.segmentId === seg.id);
      if (q) { g.quarantined = true; g.quarantine = { id: q.id, reason: q.reason, fromTick: q.fromTick, toTick: q.toTick }; }
    }
    for (const q of this.records) {
      const seg = this.segments.find((s) => s.ref === q.ref && s.station === q.station &&
        q.tick >= s.startTick && (s.endTick == null || q.tick <= s.endTick));
      const key = seg?.id ?? `UNSEGMENTED-${q.ref}-${q.station}`;
      const g = ensure(key);
      g.evidences.push({
        kind: 'qualification', id: q.id, station: q.station, ref: q.ref,
        tick: q.tick, actualTime: q.actualTime, uncertainty: q.uncertainty,
        tolerance: q.tolerance, status: q.status,
      });
    }
    for (const s of this.samples) {
      if (s.qualificationId) continue;
      const seg = this.segments.find((x) => x.ref === s.ref && x.station === s.station &&
        s.tick >= x.startTick && (x.endTick == null || s.tick <= x.endTick));
      const key = seg?.id ?? `UNSEGMENTED-${s.ref}-${s.station}`;
      const g = ensure(key);
      g.evidences.push({
        kind: 'sample-rejected', id: s.id, station: s.station, ref: s.ref,
        tick: s.tick, reasons: s.assessment.reasons.map((r) => r.code),
        quarantinedBy: s.quarantinedBy ?? null,
      });
    }
    for (const tr of this.trialReads) {
      const seg = this.segments.find((x) => x.ref === tr.ref && x.station === tr.station &&
        tr.tick >= x.startTick && (x.endTick == null || tr.tick <= x.endTick));
      const key = seg?.id ?? `UNSEGMENTED-${tr.ref}-${tr.station}`;
      const g = ensure(key);
      g.evidences.push({
        kind: 'trial-read', id: tr.id, tick: tr.tick,
        reportedGeneration: tr.reportedGeneration, registeredGeneration: tr.registeredGeneration,
        generationMismatch: tr.generationMismatch, quarantineId: tr.quarantineId ?? null,
      });
    }
    return [...groups.values()];
  }

  /** 完整状态快照（可 JSON 序列化）。 */
  snapshot() {
    return {
      operations: this.operations,
      segments: this.segments,
      custody: [...this.custody.entries()].map(([ref, c]) => ({ ref, ...c })),
      records: this.records,
      samples: this.samples.map((s) => ({
        id: s.id, station: s.station, device: s.device, ref: s.ref,
        refGeneration: s.refGeneration, tick: s.tick, actualTime: s.actualTime,
        status: s.qualificationId ? 'issued' : 'rejected',
        qualificationId: s.qualificationId ?? null,
        landedAt: s.landedAt,
        uncertainty: s.assessment.uncertainty,
        reasons: s.assessment.reasons.map((r) => ({ code: r.code, message: r.message, detail: r.detail ?? null })),
        checks: s.assessment.checks,
        quarantinedBy: s.quarantinedBy ?? null,
      })),
      trialReads: this.trialReads,
      quarantine: this.quarantine,
      requests: this.requests,
      evidence: this.queryEvidence(),
      lookup: Object.fromEntries([...this.scenario.ports.keys()].map((id) => [id, this.lookup(id)])),
    };
  }
}

/** 便捷：载入场景并完整回放。 */
export function replayScenario(scenario, options = {}) {
  const manager = new CalibrationManager(scenario, options);
  manager.replay();
  return manager;
}

export { findQuarantineAt, containsTick };

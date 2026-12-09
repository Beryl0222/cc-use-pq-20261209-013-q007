import { jointExposure, safeTickSpan, union, type StationExposure } from "../analysis/exposure.js";
import { reconcile, type Coincidence } from "../analysis/coincidences.js";
import type { ClockMap } from "../station/clock.js";
import type { Disposition, Sighting, Screening } from "../station/eligibility.js";
import type { Evidence } from "../station/ingest.js";
import type { NightPlan, TimeSpan } from "../station/schema.js";
import type { NightReview } from "../ledger/night.js";
import {
  containsTick,
  lensTimeline,
  segmentAt,
  type ResolvedSegment,
  type TickSpan,
  type Verdict,
} from "./model.js";
import { ledgerDigest, type DocumentEvidence, type OcclusionLedger } from "./intake.js";

/* --------------------------------- 时间映射 --------------------------------- */

/** 把 tick 区间按校准窗逐段做保守误差收缩，返回 UTC 毫秒区间并合并。 */
export function mapTickSpansToUtc(clock: ClockMap, spans: readonly TickSpan[], maxErrorMs: number): TimeSpan[] {
  const mapped: TimeSpan[] = [];
  for (const span of spans) {
    for (const window of clock.windows) {
      if (window.right.tick <= span.from) {
        continue;
      }
      if (window.left.tick >= span.until) {
        break;
      }
      const from = Math.max(span.from, window.left.tick);
      const until = Math.min(span.until, window.right.tick);
      const safe = safeTickSpan(clock, window, from, until, maxErrorMs);
      if (safe) {
        mapped.push(safe);
      }
    }
  }
  return union(mapped);
}

/* -------------------------------- 站/镜头叠加 -------------------------------- */

export interface LensOcclusion {
  device: string;
  registered: boolean;
  segments: ResolvedSegment[];
  openTick: TickSpan[];
  closedTick: TickSpan[];
  disputedTick: TickSpan[];
  /** 该镜头判定可观测的区间映射到 UTC 后的保守区间。 */
  usableUtc: TimeSpan[];
  disputedUtc: TimeSpan[];
}

export interface StationOcclusion {
  station: string;
  region: string;
  lenses: LensOcclusion[];
  /** 物理站层面的可观测区间：任一镜头有明确可观测依据即计入。 */
  usableUtc: TimeSpan[];
  disputedUtc: TimeSpan[];
}

export function buildStationOcclusions(
  ledger: OcclusionLedger,
  plan: NightPlan,
  clocks: ReadonlyMap<string, ClockMap>,
): StationOcclusion[] {
  const result: StationOcclusion[] = [];
  for (const station of plan.stations) {
    const timelines = ledger.view.lenses.filter(lens => lens.station === station.id);
    if (timelines.length === 0) {
      continue;
    }
    const clock = clocks.get(station.id);
    const lenses: LensOcclusion[] = timelines.map(timeline => {
      const map = (spans: TickSpan[]) =>
        clock ? mapTickSpansToUtc(clock, spans, station.maxClockErrorMs) : [];
      return {
        device: timeline.device,
        registered: station.lenses?.includes(timeline.device) ?? false,
        segments: timeline.segments,
        openTick: timeline.openSpans,
        closedTick: timeline.closedSpans,
        disputedTick: timeline.disputedSpans,
        usableUtc: map(timeline.openSpans),
        disputedUtc: map(timeline.disputedSpans),
      };
    });
    result.push({
      station: station.id,
      region: station.region,
      lenses,
      usableUtc: union(lenses.flatMap(lens => lens.usableUtc)),
      disputedUtc: union(lenses.flatMap(lens => lens.disputedUtc)),
    });
  }
  return result;
}

export function adjustStationExposure(base: StationExposure, occlusion: StationOcclusion | undefined): StationExposure {
  if (!occlusion) {
    return base;
  }
  const measures = intersectionMs(base.measures, occlusion.usableUtc);
  return { ...base, measures, exposureMs: measures.reduce((total, span) => total + span.untilMs - span.fromMs, 0) };
}

function intersectionMs(left: TimeSpan[], right: TimeSpan[]): TimeSpan[] {
  const overlaps: TimeSpan[] = [];
  const a = left.slice().sort((x, y) => x.fromMs - y.fromMs);
  const b = right.slice().sort((x, y) => x.fromMs - y.fromMs);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const fromMs = Math.max(a[i].fromMs, b[j].fromMs);
    const untilMs = Math.min(a[i].untilMs, b[j].untilMs);
    if (fromMs < untilMs) {
      overlaps.push({ fromMs, untilMs });
    }
    if (a[i].untilMs < b[j].untilMs) {
      i++;
    } else {
      j++;
    }
  }
  return overlaps;
}

/* ------------------------------ 单条观测前后核对 ------------------------------ */

export type OcclusionVerdictKind = Verdict | "no_statement";

export interface SightingOcclusion {
  id: string;
  station: string;
  device: string | null;
  deviceSource: Sighting["deviceSource"];
  tick: number;
  beforeVerdict: OcclusionVerdictKind;
  afterVerdict: OcclusionVerdictKind;
  /** 只看原说明（校正前）时该观测的复核状态。 */
  beforeState: Disposition;
  /** 应用已确认校正（校正后）的复核状态。 */
  afterState: Disposition;
  changed: boolean;
  reasons: string[];
  references: DocumentEvidence[];
}

export interface LensCluster {
  station: string;
  event: string;
  memberIds: string[];
  devices: string[];
}

export interface OcclusionBinding {
  digest: string;
  notes: number;
  corrections: number;
  applied: number;
  unresolved: number;
  rejected: number;
}

export interface OcclusionAudit {
  ledger: OcclusionLedger;
  binding: OcclusionBinding;
  stations: StationOcclusion[];
  sightings: SightingOcclusion[];
  lensClusters: LensCluster[];
  baseline: {
    status: NightReview["status"];
    counts: NightReview["counts"];
    groups: Coincidence[];
    exposure: NightReview["exposure"];
  };
}

export interface DeskSighting extends Sighting {
  occlusion?: SightingOcclusion;
}

export interface DeskScreen extends Omit<Screening, "sightings"> {
  sightings: DeskSighting[];
}

export interface DeskReview extends Omit<NightReview, "screens"> {
  screens: DeskScreen[];
  occlusion: OcclusionAudit;
}

function verdictToState(base: Disposition, verdict: OcclusionVerdictKind): Disposition {
  if (verdict === "disputed") {
    return "occlusion_disputed";
  }
  if (verdict === "closed") {
    return "occlusion_closed";
  }
  return base;
}

function claimNames(segment: ResolvedSegment | undefined): string {
  if (!segment) {
    return "";
  }
  const ids = [...segment.open, ...segment.closed].map(claim => claim.id);
  return ids.join("、");
}

function evidenceById(ledger: OcclusionLedger): Map<string, DocumentEvidence> {
  const map = new Map<string, DocumentEvidence>();
  for (const item of ledger.notes) {
    map.set("note:" + item.note.id, item.evidence);
  }
  for (const item of ledger.corrections) {
    map.set("correction:" + item.correction.id, item.evidence);
  }
  return map;
}

function adjudicate(
  sighting: Sighting,
  ledger: OcclusionLedger,
  stationOcclusions: ReadonlyMap<string, StationOcclusion>,
  evidence: ReadonlyMap<string, DocumentEvidence>,
): SightingOcclusion {
  const device = sighting.device;
  const rawLens = lensTimeline(ledger.rawView, sighting.station, device);
  const resolvedLens = lensTimeline(ledger.view, sighting.station, device);
  const beforeSegment = segmentAt(rawLens, sighting.tick);
  const afterSegment = segmentAt(resolvedLens, sighting.tick);
  const beforeVerdict: OcclusionVerdictKind = beforeSegment?.verdict ?? "no_statement";
  const afterVerdict: OcclusionVerdictKind = afterSegment?.verdict ?? "no_statement";
  const beforeState = verdictToState(sighting.state, beforeVerdict);
  const afterState = verdictToState(sighting.state, afterVerdict);

  const references = new Map<string, DocumentEvidence>();
  const collect = (segment: ResolvedSegment | undefined) => {
    if (!segment) {
      return;
    }
    for (const claim of [...segment.open, ...segment.closed]) {
      const ref = evidence.get(claim.source + ":" + claim.id);
      if (ref) {
        references.set(ref.span.sha256 + "@" + (ref.source ?? ""), ref);
      }
    }
  };
  collect(beforeSegment);
  collect(afterSegment);
  const appliedCorrections = ledger.corrections.filter(
    item => item.status === "applied"
      && item.correction.station === sighting.station
      && item.correction.device === device
      && containsTick({ from: item.correction.tick, until: item.correction.endTick }, sighting.tick),
  );
  for (const item of appliedCorrections) {
    references.set(item.evidence.span.sha256 + "@" + (item.evidence.source ?? ""), item.evidence);
  }

  const reasons: string[] = [];
  if (device) {
    const sourceText = sighting.deviceSource === "streak"
      ? "痕迹记录自带镜头字段"
      : sighting.deviceSource === "open"
        ? "痕迹未带镜头字段，回退到 open 登记的主设备"
        : "未能确定镜头";
    reasons.push(`观测 ${sighting.id} 属于物理站 ${sighting.station} 的镜头 ${device}（${sourceText}）；不同镜头同属一个物理站，跨站统计只按站计数。`);
  }

  if (beforeVerdict === "disputed") {
    reasons.push(`改正前：tick ${sighting.tick} 落在互相矛盾的遮挡说明区间（${claimNames(beforeSegment)}），“镜头已关”与“可观测”各有说法且无校正依据，该时段列为待查，观测不能参与统计。`);
  } else if (beforeVerdict === "closed") {
    reasons.push(`改正前：镜头 ${device} 在该时刻有一致的关闭说明（${claimNames(beforeSegment)}），观测因镜头遮挡不能参与。`);
  } else if (beforeVerdict === "open") {
    reasons.push(`改正前：镜头 ${device} 在该时刻的遮挡说明一致为可观测（${claimNames(beforeSegment)}）。`);
  } else {
    reasons.push("改正前：台账中没有覆盖该镜头此时段的遮挡说明，遮挡层不改变原设备记录的判定。");
  }

  if (afterVerdict === "disputed") {
    reasons.push(`改正后：已确认校正未覆盖该时刻，矛盾仍然存在（${claimNames(afterSegment)}），继续待查，观测不能参与。`);
  } else if (afterVerdict === "closed") {
    reasons.push(`改正后：镜头 ${device} 在该时刻仍被一致判定为关闭（${claimNames(afterSegment)}），观测不能参与；共用照度报告正常也不会把其他镜头的判定连带停算。`);
  } else if (afterVerdict === "open") {
    const correctionText = appliedCorrections.length
      ? `校正单 ${appliedCorrections.map(item => item.correction.id).join("、")} 已读完整并确认引用原记录，仅在其声明的镜头与子时段内作部分校正；`
      : "";
    reasons.push(`改正后：${correctionText}该镜头在该时刻有明确可观测依据（${claimNames(afterSegment)}），遮挡层放行，是否参与还取决于时钟、时窗、照度、云量与像面长度等原有判据（原状态：${sighting.state}）。`);
  } else {
    reasons.push("改正后：没有任何已确认的遮挡说明覆盖该镜头此时段，维持原复核状态。");
  }

  const stationOcc = stationOcclusions.get(sighting.station);
  if (stationOcc && device) {
    const otherClosed = stationOcc.lenses.some(lens =>
      lens.device !== device && lens.closedTick.some(span => containsTick(span, sighting.tick)));
    const otherDisputed = stationOcc.lenses.some(lens =>
      lens.device !== device && lens.disputedTick.some(span => containsTick(span, sighting.tick)));
    if (otherClosed) {
      reasons.push(`同站另一镜头在此时段单独关闭：照度(sky)报告为两镜头共用，只停算被关镜头本身，${device} 不被连带停算。`);
    }
    if (otherDisputed) {
      reasons.push("同站另一镜头在此时段存在待查分歧；物理站层面仍可由本镜头的有效区间参与共同观测统计。");
    }
  }

  return {
    id: sighting.id,
    station: sighting.station,
    device,
    deviceSource: sighting.deviceSource,
    tick: sighting.tick,
    beforeVerdict,
    afterVerdict,
    beforeState,
    afterState,
    changed: beforeState !== afterState || beforeVerdict !== afterVerdict,
    reasons,
    references: [...references.values()].sort((a, b) => a.span.from - b.span.from || a.span.sha256.localeCompare(b.span.sha256)),
  };
}

export function buildLensClusters(sightings: readonly Sighting[]): LensCluster[] {
  const clusters = new Map<string, { station: string; event: string; members: Set<string>; devices: Set<string> }>();
  for (const sighting of sightings) {
    if (!sighting.device) {
      continue;
    }
    const key = sighting.station + "\u0000" + sighting.event;
    const cluster = clusters.get(key) ?? { station: sighting.station, event: sighting.event, members: new Set(), devices: new Set() };
    cluster.members.add(sighting.id);
    cluster.devices.add(sighting.device);
    clusters.set(key, cluster);
  }
  return [...clusters.values()]
    .filter(cluster => cluster.devices.size > 1)
    .map(cluster => ({
      station: cluster.station,
      event: cluster.event,
      memberIds: [...cluster.members].sort(),
      devices: [...cluster.devices].sort(),
    }))
    .sort((a, b) => a.station.localeCompare(b.station, "en") || a.event.localeCompare(b.event, "en"));
}

export function applyOcclusion(base: NightReview, ledger: OcclusionLedger, plan: NightPlan): DeskReview {
  if (base.night !== ledger.night) {
    throw new Error("occlusion ledger night does not match review night");
  }
  const clocks = new Map<string, ClockMap>(base.screens.map(screen => [screen.station, screen.clock]));
  const stationOcclusions = buildStationOcclusions(ledger, plan, clocks);
  const occByStation = new Map(stationOcclusions.map(item => [item.station, item]));
  const evidence = evidenceById(ledger);

  const traces: SightingOcclusion[] = [];
  const screens: DeskScreen[] = base.screens.map(screen => ({
    ...screen,
    sightings: screen.sightings.map(sighting => {
      const trace = adjudicate(sighting, ledger, occByStation, evidence);
      traces.push(trace);
      return { ...sighting, state: trace.afterState, occlusion: trace };
    }),
  }));
  const sightings = screens.flatMap(screen => screen.sightings);
  const groups = reconcile(sightings, plan);

  const exposureStations = base.exposure.stations.map(stationExposure =>
    adjustStationExposure(stationExposure, occByStation.get(stationExposure.station)));
  const exposure = { stations: exposureStations, regions: jointExposure(exposureStations) };

  const eligible = sightings.filter(entry => entry.state === "eligible").length;
  const counts: NightReview["counts"] = {
    eligible,
    held: sightings.length - eligible,
    confirmed: groups.filter(group => group.state === "confirmed").length,
    isolated: groups.filter(group => group.state === "isolated").length,
    needsReview: groups.filter(group => group.state === "needs_review").length,
  };

  const binding: OcclusionBinding = {
    digest: ledgerDigest(ledger),
    notes: ledger.counts.notes,
    corrections: ledger.counts.corrections,
    applied: ledger.counts.applied,
    unresolved: ledger.counts.unresolved,
    rejected: ledger.counts.rejected,
  };

  return {
    ...base,
    screens,
    groups,
    exposure,
    counts,
    occlusion: {
      ledger,
      binding,
      stations: stationOcclusions,
      sightings: traces.sort((a, b) => a.id.localeCompare(b.id, "en")),
      lensClusters: buildLensClusters(sightings),
      baseline: {
        status: base.status,
        counts: base.counts,
        groups: base.groups,
        exposure: base.exposure,
      },
    },
  };
}

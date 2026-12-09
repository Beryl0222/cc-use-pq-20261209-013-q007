import { integer, label, object, oneOf, type NightPlan } from "../station/schema.js";

/**
 * 分镜头遮挡说明与校正单的领域模型。
 *
 * 时间刻度与设备记录一致：整数 tick、左闭右开区间 [tick, endTick)。
 * 遮挡判定始终落到“物理站 + 镜头(device)”这一层；物理站本身可以有多个镜头，
 * 共用同一份照度(sky)报告。
 */

export const OCCLUSION_KIND = 6;
export const CORRECTION_KIND = 7;

export const DOCUMENT_KIND = { occlusion: OCCLUSION_KIND, correction: CORRECTION_KIND } as const;

export type OcclusionState = "open" | "closed";
export type CorrectionAction = "withdraw" | "replace";
export type Verdict = OcclusionState | "disputed";

const MAX_TICK = 86_400_000;
const MAX_TEXT = 128;
const DIGEST_RE = /^[0-9a-f]{64}$/;

export interface OcclusionNote {
  type: "occlusion";
  /** 说明编号，校正单通过它引用原说明。 */
  id: string;
  /** 物理站 id（必须在夜班计划内）。 */
  station: string;
  /** 镜头编号（分镜头）。 */
  device: string;
  /** 送说明的值班员，自由文本，可含中文。 */
  officer?: string;
  tick: number;
  endTick: number;
  /** closed=镜头已关/被遮挡；open=可观测。 */
  state: OcclusionState;
  /** 送达时刻（UTC ms，可选）。 */
  sentAtMs?: number;
}

export interface Correction {
  type: "correction";
  /** 校正单编号。 */
  id: string;
  /** 被校正的原遮挡说明 id。 */
  target: string;
  station: string;
  /** 校正只作用于该镜头。 */
  device: string;
  /** 部分校正的子时段，左闭右开，必须落在原说明区间内。 */
  tick: number;
  endTick: number;
  /**
   * withdraw：在子时段内撤销原说明的效力（原说明在子时段之外仍然有效）。
   * replace：在子时段内以 state 替换原说明的说法。
   */
  action: CorrectionAction;
  state?: OcclusionState;
  /** 校正签发人，自由文本，可含中文。 */
  officer?: string;
  /** 可选：引用原帧的 SHA-256（线协议整帧字节哈希），用于强确认。 */
  targetSha256?: string;
  reason?: string;
}

export type OcclusionDocument = OcclusionNote | Correction;

export interface TickSpan {
  from: number;
  until: number;
}

export interface ClaimRef {
  source: "note" | "correction";
  id: string;
  state: OcclusionState;
}

export interface ResolvedSegment extends TickSpan {
  verdict: Verdict;
  open: ClaimRef[];
  closed: ClaimRef[];
}

export interface LensTimeline {
  station: string;
  device: string;
  /** 覆盖所有声明边界的原子时段及其判定。 */
  segments: ResolvedSegment[];
  /** 判定为可观测的区间（合并相邻/相接）。 */
  openSpans: TickSpan[];
  /** 判定为镜头关闭的区间。 */
  closedSpans: TickSpan[];
  /** 存在分歧且无依据裁决的待查区间。 */
  disputedSpans: TickSpan[];
}

export interface OcclusionView {
  lenses: LensTimeline[];
}

export type CorrectionStatus = "applied" | "unresolved" | "rejected";

export interface CorrectionResolution {
  correction: Correction;
  status: CorrectionStatus;
  reason?: string;
}

function text(value: unknown, name: string, max = MAX_TEXT): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new Error(name + " must be a non-empty text under " + max + " characters");
  }
  return value;
}

function interval(row: Record<string, unknown>): TickSpan {
  const tick = integer(row.tick, "tick", 0, MAX_TICK);
  const endTick = integer(row.endTick, "endTick", tick + 1, MAX_TICK);
  return { from: tick, until: endTick };
}

export function parseNote(kind: number, value: unknown): OcclusionNote {
  const row = object(value, "occlusion note");
  if (row.type !== "occlusion") {
    throw new Error("occlusion note type is unsupported");
  }
  if (DOCUMENT_KIND.occlusion !== kind) {
    throw new Error("frame kind differs from occlusion note type");
  }
  const names = ["type", "id", "station", "device", "officer", "tick", "endTick", "state", "sentAtMs"];
  const unknown = Object.keys(row).filter(key => !names.includes(key));
  if (unknown.length) {
    throw new Error("occlusion note has unknown fields: " + unknown.sort().join(", "));
  }
  const span = interval(row);
  const note: OcclusionNote = {
    type: "occlusion",
    id: label(row.id, "occlusion id"),
    station: label(row.station, "station"),
    device: label(row.device, "device"),
    tick: span.from,
    endTick: span.until,
    state: oneOf<OcclusionState>(row.state, ["open", "closed"], "occlusion state"),
  };
  const officer = text(row.officer, "officer");
  if (officer !== undefined) {
    note.officer = officer;
  }
  if (row.sentAtMs !== undefined) {
    note.sentAtMs = integer(row.sentAtMs, "sentAtMs", 0, 4_102_444_800_000);
  }
  return note;
}

export function parseCorrection(kind: number, value: unknown): Correction {
  const row = object(value, "correction");
  if (row.type !== "correction") {
    throw new Error("correction type is unsupported");
  }
  if (DOCUMENT_KIND.correction !== kind) {
    throw new Error("frame kind differs from correction type");
  }
  const names = [
    "type", "id", "target", "station", "device", "tick", "endTick",
    "action", "state", "officer", "targetSha256", "reason",
  ];
  const unknown = Object.keys(row).filter(key => !names.includes(key));
  if (unknown.length) {
    throw new Error("correction has unknown fields: " + unknown.sort().join(", "));
  }
  const span = interval(row);
  const action = oneOf<CorrectionAction>(row.action ?? "withdraw", ["withdraw", "replace"], "correction action");
  const correction: Correction = {
    type: "correction",
    id: label(row.id, "correction id"),
    target: label(row.target, "correction target"),
    station: label(row.station, "station"),
    device: label(row.device, "device"),
    tick: span.from,
    endTick: span.until,
    action,
  };
  if (action === "replace") {
    correction.state = oneOf<OcclusionState>(row.state, ["open", "closed"], "correction state");
  } else if (row.state !== undefined) {
    throw new Error("withdraw correction must not carry a replacement state");
  }
  if (row.targetSha256 !== undefined) {
    if (typeof row.targetSha256 !== "string" || !DIGEST_RE.test(row.targetSha256)) {
      throw new Error("targetSha256 must be a lowercase SHA-256 hex digest");
    }
    correction.targetSha256 = row.targetSha256;
  }
  const officer = text(row.officer, "officer");
  if (officer !== undefined) {
    correction.officer = officer;
  }
  const reason = text(row.reason, "reason");
  if (reason !== undefined) {
    correction.reason = reason;
  }
  return correction;
}

export function parseDocument(kind: number, value: unknown): OcclusionDocument {
  if (kind === DOCUMENT_KIND.occlusion) {
    return parseNote(kind, value);
  }
  if (kind === DOCUMENT_KIND.correction) {
    return parseCorrection(kind, value);
  }
  throw new Error("unsupported occlusion document kind " + kind);
}

export function validateNoteAgainstPlan(note: OcclusionNote, plan: NightPlan): string | undefined {
  const station = plan.stations.find(item => item.id === note.station);
  if (!station) {
    return "unknown station " + note.station;
  }
  if (station.lenses && station.lenses.length > 0 && !station.lenses.includes(note.device)) {
    return "device " + note.device + " is not a registered lens of " + note.station;
  }
  return undefined;
}

/* ---------------------------------- 区间代数 ---------------------------------- */

export function mergeSpans(spans: TickSpan[]): TickSpan[] {
  const ordered = spans
    .filter(span => Number.isInteger(span.from) && Number.isInteger(span.until) && span.from < span.until)
    .sort((a, b) => a.from - b.from || a.until - b.until);
  const result: TickSpan[] = [];
  for (const span of ordered) {
    const latest = result.at(-1);
    if (latest && span.from <= latest.until) {
      latest.until = Math.max(latest.until, span.until);
    } else {
      result.push({ from: span.from, until: span.until });
    }
  }
  return result;
}

export function subtractSpans(base: TickSpan[], cuts: TickSpan[]): TickSpan[] {
  const result: TickSpan[] = [];
  for (const piece of mergeSpans(base)) {
    let cursor = piece.from;
    for (const cut of mergeSpans(cuts)) {
      if (cut.until <= cursor || cut.from >= piece.until) {
        continue;
      }
      const lo = Math.max(cursor, cut.from);
      const hi = Math.min(piece.until, cut.until);
      if (cursor < lo) {
        result.push({ from: cursor, until: lo });
      }
      cursor = Math.max(cursor, hi);
      if (cursor >= piece.until) {
        break;
      }
    }
    if (cursor < piece.until) {
      result.push({ from: cursor, until: piece.until });
    }
  }
  return mergeSpans(result);
}

export function intersectSpans(left: TickSpan[], right: TickSpan[]): TickSpan[] {
  const overlaps: TickSpan[] = [];
  const a = mergeSpans(left);
  const b = mergeSpans(right);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const from = Math.max(a[i].from, b[j].from);
    const until = Math.min(a[i].until, b[j].until);
    if (from < until) {
      overlaps.push({ from, until });
    }
    if (a[i].until < b[j].until) {
      i++;
    } else {
      j++;
    }
  }
  return overlaps;
}

export function spanDuration(spans: TickSpan[]): number {
  return mergeSpans(spans).reduce((total, span) => total + span.until - span.from, 0);
}

export function containsTick(span: TickSpan, tick: number): boolean {
  return span.from <= tick && tick < span.until;
}

/* -------------------------------- 引用确认与裁决 ------------------------------- */

export interface ConfirmedCorrection extends CorrectionResolution {
  /** 确认后参与裁决的校正单。 */
  correction: Correction;
}

/**
 * 校正单必须在读完整（已通过帧解码与 schema）后，引用的原说明也能按 id
 * （以及可选的原帧 SHA-256、站、镜头、子时段包含关系）确认，才允许进入裁决。
 * 任何无法确认的校正都只登记为 unresolved/rejected，绝不改变有效视图。
 */
export function confirmCorrections(
  notes: readonly OcclusionNote[],
  corrections: readonly Correction[],
  digestOf?: (note: OcclusionNote) => string | undefined,
): CorrectionResolution[] {
  const byId = new Map(notes.map(note => [note.id, note]));
  return corrections.map(correction => {
    const target = byId.get(correction.target);
    if (!target) {
      return { correction, status: "unresolved", reason: "target_missing" };
    }
    if (correction.station !== target.station) {
      return { correction, status: "rejected", reason: "station_mismatch" };
    }
    if (correction.device !== target.device) {
      return { correction, status: "rejected", reason: "device_mismatch" };
    }
    if (correction.tick < target.tick || correction.endTick > target.endTick) {
      return { correction, status: "rejected", reason: "scope_outside_target" };
    }
    if (correction.targetSha256) {
      const actual = digestOf?.(target);
      if (actual !== correction.targetSha256) {
        return { correction, status: "rejected", reason: "target_digest_mismatch" };
      }
    }
    return { correction, status: "applied" };
  });
}

interface EffectiveClaim extends ClaimRef, TickSpan {}

function buildClaims(
  notes: readonly OcclusionNote[],
  applied: readonly Correction[],
): Map<string, { station: string; device: string; claims: EffectiveClaim[] }> {
  const groups = new Map<string, { station: string; device: string; claims: EffectiveClaim[] }>();
  const keyOf = (station: string, device: string) => station + "\u0000" + device;
  const group = (station: string, device: string) => {
    const key = keyOf(station, device);
    let item = groups.get(key);
    if (!item) {
      item = { station, device, claims: [] };
      groups.set(key, item);
    }
    return item;
  };

  // 每条原说明先贡献一个完整区间；withdraw 校正按子时段逐次切走。
  const piecesByNote = new Map<string, TickSpan[]>();
  for (const note of notes) {
    piecesByNote.set(note.id, [{ from: note.tick, until: note.endTick }]);
  }
  for (const correction of applied) {
    const pieces = piecesByNote.get(correction.target);
    const scope = { from: correction.tick, until: correction.endTick };
    if (pieces) {
      piecesByNote.set(correction.target, subtractSpans(pieces, [scope]));
    }
    const target = notes.find(note => note.id === correction.target);
    if (correction.action === "replace" && correction.state && target) {
      group(correction.station, correction.device).claims.push({
        from: scope.from, until: scope.until,
        source: "correction", id: correction.id, state: correction.state,
      });
    }
  }
  for (const note of notes) {
    for (const piece of piecesByNote.get(note.id) ?? []) {
      group(note.station, note.device).claims.push({
        from: piece.from, until: piece.until,
        source: "note", id: note.id, state: note.state,
      });
    }
  }
  return groups;
}

function classifySegment(span: TickSpan, claims: EffectiveClaim[]): ResolvedSegment {
  const covering = claims.filter(claim => claim.from <= span.from && claim.until >= span.until);
  const open = covering.filter(claim => claim.state === "open").map(({ source, id, state }) => ({ source, id, state }));
  const closed = covering.filter(claim => claim.state === "closed").map(({ source, id, state }) => ({ source, id, state }));
  let verdict: Verdict;
  if (open.length > 0 && closed.length > 0) {
    verdict = "disputed";
  } else if (open.length > 0) {
    verdict = "open";
  } else {
    verdict = "closed";
  }
  return { ...span, verdict, open, closed };
}

export function buildView(
  notes: readonly OcclusionNote[],
  resolutions: readonly CorrectionResolution[] = [],
): OcclusionView {
  const applied = resolutions
    .filter((resolution): resolution is CorrectionResolution & { status: "applied" } => resolution.status === "applied")
    .map(resolution => resolution.correction);
  const groups = buildClaims(notes, applied);
  const lenses: LensTimeline[] = [];
  for (const item of groups.values()) {
    const boundaries = [...new Set(item.claims.flatMap(claim => [claim.from, claim.until]))]
      .sort((a, b) => a - b);
    const segments: ResolvedSegment[] = [];
    for (let i = 0; i + 1 < boundaries.length; i++) {
      const span = { from: boundaries[i], until: boundaries[i + 1] };
      if (span.from < span.until) {
        segments.push(classifySegment(span, item.claims));
      }
    }
    const collect = (verdict: Verdict): TickSpan[] =>
      mergeSpans(segments.filter(segment => segment.verdict === verdict).map(segment => ({ from: segment.from, until: segment.until })));
    lenses.push({
      station: item.station,
      device: item.device,
      segments,
      openSpans: collect("open"),
      closedSpans: collect("closed"),
      disputedSpans: collect("disputed"),
    });
  }
  lenses.sort((a, b) => a.station.localeCompare(b.station, "en") || a.device.localeCompare(b.device, "en"));
  return { lenses };
}

export function lensTimeline(view: OcclusionView, station: string, device: string | null | undefined): LensTimeline | undefined {
  if (!device) {
    return undefined;
  }
  return view.lenses.find(lens => lens.station === station && lens.device === device);
}

export function segmentAt(lens: LensTimeline | undefined, tick: number): ResolvedSegment | undefined {
  if (!lens) {
    return undefined;
  }
  return lens.segments.find(segment => containsTick(segment, tick));
}

export interface OcclusionResolution {
  /** 每张校正单的引用确认结果。 */
  resolutions: CorrectionResolution[];
  /** 只按原说明（校正前）的视图。 */
  rawView: OcclusionView;
  /** 应用全部已确认校正（校正后）的视图。 */
  view: OcclusionView;
}

/**
 * 一站式纯函数：确认校正引用 → 分别构建改正前/后视图。
 * 不触碰任何既有复核对象，便于台席与测试直接核对。
 */
export function resolveOcclusion(
  notes: readonly OcclusionNote[],
  corrections: readonly Correction[],
  digestOf?: (note: OcclusionNote) => string | undefined,
): OcclusionResolution {
  const resolutions = confirmCorrections(notes, corrections, digestOf);
  return {
    resolutions,
    rawView: buildView(notes, []),
    view: buildView(notes, resolutions),
  };
}

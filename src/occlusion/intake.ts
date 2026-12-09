import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { FrameReader, frameBytes, sha256, type Span, type WireEvent } from "../wire/frames.js";
import type { CaptureFault, Evidence } from "../station/ingest.js";
import type { NightPlan } from "../station/schema.js";
import { canonical } from "../ledger/issue.js";
import {
  DOCUMENT_KIND,
  buildView,
  confirmCorrections,
  parseDocument,
  validateNoteAgainstPlan,
  type Correction,
  type CorrectionResolution,
  type CorrectionStatus,
  type OcclusionNote,
  type OcclusionView,
} from "./model.js";

export type DocumentEvidence = Evidence & { source?: string };

export interface StoredNote {
  note: OcclusionNote;
  evidence: DocumentEvidence;
}

export interface StoredCorrection {
  correction: Correction;
  evidence: DocumentEvidence;
}

export interface LedgerCorrection extends StoredCorrection, CorrectionResolution {}

export interface DocumentSource {
  path?: string;
  bytes: number;
  digest: string;
}

export interface OcclusionLedger {
  version: 1;
  night: string;
  planDigest: string;
  sources: DocumentSource[];
  /** 可参与裁决的原遮挡说明（同号重发只计 repeats，同号异文已隔离）。 */
  notes: StoredNote[];
  noteRepeats: number;
  /** 全部校正单及其引用确认结果；未确认者 status 非 applied 且不进入视图。 */
  corrections: LedgerCorrection[];
  /** 只按原说明（不含任何校正）得到的视图，即“改正前”。 */
  rawView: OcclusionView;
  /** 应用全部已确认校正后的视图，即“改正后”。 */
  view: OcclusionView;
  faults: CaptureFault[];
  counts: {
    notes: number;
    corrections: number;
    applied: number;
    unresolved: number;
    rejected: number;
    disputedSpans: number;
  };
}

const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
const MAX_DOCUMENT_EVENTS = 100_000;
const LEDGER_LIMIT = 12 * 1024 * 1024;

export function ledgerDigest(ledger: OcclusionLedger): string {
  return sha256(canonical(ledger));
}

/**
 * 流式接收分镜头遮挡说明与校正单。
 *
 * 帧只有在 0x7e 定界、转义还原、CRC 与 JSON/schema 全部通过后才会成为文档；
 * 校正单即使已经解析，也必须在 finish() 时通过引用确认才会进入有效视图。
 * 在此之前不存在任何被涂改的复核状态——夜班复核使用的 Capture/ NightReview
 * 是独立对象，台账只产出派生视图。
 */
export class OcclusionIntake {
  private frameReader: FrameReader;
  private readonly notesById = new Map<string, StoredNote>();
  private readonly correctionById = new Map<string, StoredCorrection>();
  private readonly conflictedNoteIds = new Set<string>();
  private readonly conflictedCorrectionIds = new Set<string>();
  private readonly faults: CaptureFault[] = [];
  private readonly sources: DocumentSource[] = [];
  private repeats = 0;
  private bytes = 0;
  private eventCount = 0;
  private currentSource: string | undefined;
  private final: OcclusionLedger | undefined;

  constructor(readonly plan: NightPlan) {
    this.frameReader = new FrameReader(event => this.receive(event));
  }

  /**
   * 每个原件是一条自定界流：切换来源时换新的 FrameReader，使帧 span 始终
   * 相对该文件字节从零算起；共享的文档台账（说明/校正/故障）仍汇总在本 intake。
   */
  beginSource(path: string): void {
    this.currentSource = path;
    this.frameReader = new FrameReader(event => this.receive(event));
  }

  /** 结束当前来源的成帧，带出尾部截断等故障。 */
  endSource(): void {
    this.frameReader.finish();
  }

  private receive(event: WireEvent): void {
    if (++this.eventCount > MAX_DOCUMENT_EVENTS) {
      throw new Error("document stream has too many records or faults");
    }
    if (event.type === "fault") {
      this.faults.push({ code: event.code, span: event.span });
      return;
    }
    let document;
    try {
      document = parseDocument(event.kind, event.value);
    } catch (error) {
      this.faults.push({ code: "schema", message: (error as Error).message, span: event.span });
      return;
    }
    const evidence: DocumentEvidence = {
      station: document.station,
      span: event.span as Span,
      ...(this.currentSource ? { source: this.currentSource } : {}),
    };
    if (document.type === "occlusion") {
      const problem = validateNoteAgainstPlan(document, this.plan);
      if (problem) {
        this.faults.push({ code: "document_rejected", message: problem, span: event.span });
        return;
      }
      this.storeNote(document, evidence);
      return;
    }
    this.storeCorrection(document, evidence);
  }

  private storeNote(note: OcclusionNote, evidence: DocumentEvidence): void {
    const before = this.notesById.get(note.id);
    if (before) {
      if (before.evidence.span.sha256 === evidence.span.sha256) {
        this.repeats++;
        return;
      }
      this.conflictedNoteIds.add(note.id);
      this.faults.push({
        code: "note_id_conflict", span: evidence.span,
        message: "note id " + note.id + " first seen at byte " + before.evidence.span.from,
      });
      return;
    }
    this.notesById.set(note.id, { note, evidence });
  }

  private storeCorrection(correction: Correction, evidence: DocumentEvidence): void {
    const before = this.correctionById.get(correction.id);
    if (before) {
      if (before.evidence.span.sha256 === evidence.span.sha256) {
        this.repeats++;
        return;
      }
      this.conflictedCorrectionIds.add(correction.id);
      this.faults.push({
        code: "correction_id_conflict", span: evidence.span,
        message: "correction id " + correction.id + " first seen at byte " + before.evidence.span.from,
      });
      return;
    }
    this.correctionById.set(correction.id, { correction, evidence });
  }

  push(bytes: Uint8Array): void {
    if (this.final) {
      throw new Error("document intake already finished");
    }
    if (this.bytes + bytes.byteLength > MAX_DOCUMENT_BYTES) {
      throw new Error("document stream exceeds the input size limit");
    }
    this.bytes += bytes.byteLength;
    this.frameReader.push(bytes);
  }

  recordSource(source: DocumentSource): void {
    this.sources.push(source);
  }

  finish(): OcclusionLedger {
    if (this.final) {
      return this.final;
    }
    this.frameReader.finish();

    const notes = [...this.notesById.values()].filter(item => !this.conflictedNoteIds.has(item.note.id));
    const correctionInputs = [...this.correctionById.values()]
      .filter(item => !this.conflictedCorrectionIds.has(item.correction.id));
    const resolutions: CorrectionResolution[] = confirmCorrections(
      notes.map(item => item.note),
      correctionInputs.map(item => item.correction),
      target => this.notesById.get(target.id)?.evidence.span.sha256,
    );
    const statusById = new Map(resolutions.map(resolution => [resolution.correction.id, resolution]));
    const corrections: LedgerCorrection[] = correctionInputs.map(item => {
      const resolution = statusById.get(item.correction.id)!;
      return {
        ...item,
        status: resolution.status as CorrectionStatus,
        ...(resolution.reason ? { reason: resolution.reason } : {}),
      };
    });
    const rawView = buildView(notes.map(item => item.note), []);
    const view = buildView(notes.map(item => item.note), resolutions);
    const disputedSpans = view.lenses.reduce((total, lens) => total + lens.disputedSpans.reduce((n, span) => n + span.until - span.from, 0), 0);
    this.final = {
      version: 1,
      night: this.plan.night,
      planDigest: sha256(canonical(this.plan)),
      sources: [...this.sources],
      notes,
      noteRepeats: this.repeats,
      corrections,
      rawView,
      view,
      faults: this.faults,
      counts: {
        notes: notes.length,
        corrections: corrections.length,
        applied: corrections.filter(item => item.status === "applied").length,
        unresolved: corrections.filter(item => item.status === "unresolved").length,
        rejected: corrections.filter(item => item.status === "rejected").length,
        disputedSpans,
      },
    };
    return this.final;
  }
}

export async function readOcclusionLedger(
  paths: readonly string[],
  plan: NightPlan,
  chunkSize: number,
): Promise<OcclusionLedger> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1024 * 1024) {
    throw new Error("chunk size must be between one byte and one MiB");
  }
  if (paths.length === 0) {
    throw new Error("provide at least one --document stream");
  }
  const intake = new OcclusionIntake(plan);
  for (const path of paths) {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) {
      throw new Error("document input must be a regular file under sixty-four MiB");
    }
    const hash = createHash("sha256");
    let bytes = 0;
    intake.beginSource(path);
    for await (const chunk of createReadStream(path, { highWaterMark: chunkSize })) {
      const buffer = chunk as Buffer;
      bytes += buffer.length;
      hash.update(buffer);
      intake.push(buffer);
    }
    intake.endSource();
    intake.recordSource({ path, bytes, digest: hash.digest("hex") });
  }
  return intake.finish();
}

export function assertLedger(value: unknown): OcclusionLedger {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row !== "object" || row.version !== 1 || typeof row.night !== "string") {
    throw new Error("occlusion ledger is not a version 1 ledger");
  }
  for (const key of ["notes", "corrections", "rawView", "view", "faults", "counts", "sources"]) {
    if (!(key in row)) {
      throw new Error("occlusion ledger missing " + key);
    }
  }
  return value as OcclusionLedger;
}

export async function loadLedgerFile(path: string): Promise<OcclusionLedger> {
  const info = await stat(path);
  if (!info.isFile() || info.size > LEDGER_LIMIT) {
    throw new Error("ledger must be a regular file under twelve MiB");
  }
  return assertLedger(JSON.parse(await readFile(path, "utf8")));
}

/**
 * 直接从已解析的 JSON 文档数组（occlusion/correction）构建台账。
 * 内部仍走完整的帧编码→流式成帧管道，保证与线协议接收同一条校验路径。
 */
export function readOcclusionEntries(plan: NightPlan, value: unknown): OcclusionLedger {
  if (!Array.isArray(value) || value.length > 100_000) {
    throw new Error("document entries must be an array of at most 100000 records");
  }
  const intake = new OcclusionIntake(plan);
  const frames: Buffer[] = [];
  for (const item of value) {
    const row = item as Record<string, unknown>;
    if (typeof row?.type !== "string" || !Object.hasOwn(DOCUMENT_KIND, row.type)) {
      throw new Error("entries must contain occlusion or correction documents");
    }
    const kind = DOCUMENT_KIND[row.type as keyof typeof DOCUMENT_KIND];
    frames.push(frameBytes(kind, parseDocument(kind, item)));
  }
  intake.push(Buffer.concat(frames));
  return intake.finish();
}

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { frameBytes } from "./wire/frames.js";
import { integer, label, object, parsePlan, parseRecord, recordKind, type CaptureRecord } from "./station/schema.js";
import { explain, loadNight, type CaptureInput, type NightReview } from "./ledger/night.js";
import { canonical, inspectEvidence, inspectSpanFile, makeEdition, verifyEdition, writeNew } from "./ledger/issue.js";
import { appendHistory, readHistory } from "./ledger/history.js";
import { applyOcclusion, type DeskReview, type DeskSighting } from "./occlusion/overlay.js";
import {
  DOCUMENT_KIND,
  parseDocument,
} from "./occlusion/model.js";
import {
  assertLedger,
  loadLedgerFile,
  readOcclusionLedger,
  readOcclusionEntries,
  ledgerDigest,
  type OcclusionLedger,
} from "./occlusion/intake.js";

const commands = {
  encode: ["entries", "out"],
  review: ["plan", "capture", "chunk", "out", "occlusion", "ledger", "notes", "corrections", "document", "docs"],
  compare: ["plan", "capture", "widths"],
  issue: ["plan", "capture", "chunk", "out", "occlusion", "ledger", "notes", "corrections", "registry", "document", "docs"],
  verify: ["plan", "capture", "chunk", "edition", "occlusion", "ledger", "notes", "corrections", "document", "docs"],
  explain: ["plan", "capture", "chunk", "id", "occlusion", "ledger", "notes", "corrections", "document", "docs"],
  intake: ["plan", "document", "docs", "entries", "out", "chunk"],
  history: ["registry", "digest"],
  ledger: ["ledger"],
} as const;

type Command = keyof typeof commands;

const COMMAND_ALIASES: Record<string, Command> = {
  receive: "intake",
  ingest: "intake",
  occlude: "intake",
  occlusion: "intake",
  corrections: "intake",
  correct: "intake",
  amend: "intake",
  documents: "intake",
  publications: "history",
  audit: "ledger",
};

async function jsonFile(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 12 * 1024 * 1024) {
    throw new Error("JSON input must be a regular file under twelve MiB");
  }
  return JSON.parse(await readFile(path, "utf8"));
}

export class Options {
  private readonly values = new Map<string, string[]>();

  constructor(tokens: string[], allowed: readonly string[]) {
    for (let i = 0; i < tokens.length; i += 2) {
      const key = tokens[i].startsWith("--") ? tokens[i].slice(2) : "";
      const value = tokens[i + 1];
      if (!allowed.includes(key) || !value || value.startsWith("--")) {
        throw new Error("invalid option " + tokens[i]);
      }
      const existing = this.values.get(key) ?? [];
      const repeatable = key === "capture" || key === "document" || key === "docs";
      if (existing.length && !repeatable) {
        throw new Error("repeated option: " + key);
      }
      existing.push(value);
      this.values.set(key, existing);
    }
  }

  required(key: string): string {
    const value = this.optional(key);
    if (value === undefined) {
      throw new Error("missing --" + key);
    }
    return value;
  }

  optional(key: string): string | undefined {
    return this.values.get(key)?.[0];
  }

  /** 取多个同义选项的第一个值。 */
  firstOf(...keys: string[]): string | undefined {
    for (const key of keys) {
      const value = this.optional(key);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }

  all(key: string): string[] {
    return this.values.get(key) ?? [];
  }

  captures(): CaptureInput[] {
    const values = this.values.get("capture") ?? [];
    if (values.length === 0) {
      throw new Error("provide at least one --capture station=filename");
    }
    return values.map(value => {
      const i = value.indexOf("=");
      if (i <= 0 || i === value.length - 1) {
        throw new Error("invalid capture mapping");
      }
      return { station: label(value.slice(0, i), "capture station"), path: value.slice(i + 1) };
    });
  }

  documents(): string[] {
    return [...new Set([...this.all("document"), ...this.all("docs")])];
  }
}

export function chunkValue(text: string): number {
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("chunk width must be a positive decimal integer");
  }
  return integer(Number(text), "chunk width", 1, 1024 * 1024);
}

function encode(value: unknown): Buffer {
  if (!Array.isArray(value) || value.length > 100000) {
    throw new Error("entries must be a capture record array");
  }
  const frames: Buffer[] = [];
  for (const item of value) {
    const row = object(item, "record");
    if (typeof row.type !== "string") {
      throw new Error("unknown record type");
    }
    if (Object.hasOwn(DOCUMENT_KIND, row.type)) {
      const kind = DOCUMENT_KIND[row.type as keyof typeof DOCUMENT_KIND];
      frames.push(frameBytes(kind, parseDocument(kind, row)));
    } else if (Object.hasOwn(recordKind, row.type)) {
      const kind = recordKind[row.type as CaptureRecord["type"]];
      frames.push(frameBytes(kind, parseRecord(kind, row)));
    } else {
      throw new Error("unknown record type");
    }
  }
  return Buffer.concat(frames);
}

/** 遮挡输入可以是已提交台账 JSON、文档条目 JSON 数组，或 0x7e 线协议流。 */
async function resolveOcclusionPath(
  path: string,
  plan: Awaited<ReturnType<typeof parsePlan>>,
  chunk: number,
): Promise<OcclusionLedger> {
  const info = await stat(path);
  if (!info.isFile()) {
    throw new Error("occlusion input must be a regular file: " + path);
  }
  const text = await readFile(path, "utf8").catch(() => null);
  if (text !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
      && (parsed as { version?: unknown }).version === 1
      && Array.isArray((parsed as { notes?: unknown }).notes)
      && "view" in parsed) {
      const ledger = assertLedger(parsed);
      if (ledger.night !== plan.night) {
        throw new Error("occlusion ledger night does not match plan");
      }
      return ledger;
    }
    if (Array.isArray(parsed)) {
      return readOcclusionEntries(plan, parsed);
    }
  }
  return readOcclusionLedger([path], plan, chunk);
}

async function resolveOcclusionLedger(
  plan: Awaited<ReturnType<typeof parsePlan>>,
  chunk: number,
  opts: Options,
): Promise<OcclusionLedger | undefined> {
  const target = opts.firstOf("occlusion", "ledger", "notes", "corrections");
  if (target) {
    return resolveOcclusionPath(target, plan, chunk);
  }
  const documents = opts.documents();
  if (documents.length > 0) {
    return readOcclusionLedger(documents, plan, chunk);
  }
  return undefined;
}

async function resolveDeskReview(
  plan: Awaited<ReturnType<typeof parsePlan>>,
  captures: CaptureInput[],
  chunk: number,
  opts: Options,
): Promise<NightReview | DeskReview> {
  const review = await loadNight(plan, captures, chunk);
  const ledger = await resolveOcclusionLedger(plan, chunk, opts);
  if (!ledger) {
    return review;
  }
  return applyOcclusion(review, ledger, plan);
}

export async function run(argv: string[]): Promise<{ value: unknown; exitCode: number }> {
  const [first, ...tokens] = argv;
  if (!first || first === "--help") {
    return { value: { commands: Object.keys(commands), input: "--capture station=filename; repeat for each station" }, exitCode: 0 };
  }
  const command = COMMAND_ALIASES[first] ?? (Object.hasOwn(commands, first) ? first as Command : undefined);
  if (!command) {
    throw new Error("unknown command " + first);
  }
  const opts = new Options(tokens, commands[command]);

  if (command === "history") {
    const registry = opts.required("registry");
    const entries = await readHistory(registry);
    const digest = opts.optional("digest");
    const selected = digest ? entries.filter(entry => entry.editionDigest === digest) : entries;
    return { value: { registry, count: selected.length, entries: selected }, exitCode: 0 };
  }

  if (command === "ledger") {
    const path = opts.required("ledger");
    const ledger = await loadLedgerFile(path);
    return { value: { file: path, digest: ledgerDigest(ledger), ...ledger }, exitCode: 0 };
  }

  if (command === "encode") {
    const data = encode(await jsonFile(opts.required("entries")));
    await writeNew(opts.required("out"), data);
    return { value: { bytes: data.length }, exitCode: 0 };
  }

  const plan = parsePlan(await jsonFile(opts.required("plan")));

  if (command === "intake") {
    const chunk = chunkValue(opts.optional("chunk") ?? "65536");
    const entriesPath = opts.optional("entries");
    const paths = opts.documents();
    let ledger: OcclusionLedger;
    if (entriesPath) {
      if (paths.length > 0) {
        throw new Error("use either --entries or --document, not both");
      }
      ledger = readOcclusionEntries(plan, await jsonFile(entriesPath));
    } else {
      if (paths.length === 0) {
        throw new Error("provide --document wire paths or --entries JSON array");
      }
      ledger = await readOcclusionLedger(paths, plan, chunk);
    }
    const out = opts.optional("out");
    if (out) {
      await writeNew(out, JSON.stringify(ledger, null, 2) + "\n");
      return {
        value: { out, digest: ledgerDigest(ledger), ...ledger.counts, faults: ledger.faults.length },
        exitCode: 0,
      };
    }
    return { value: ledger, exitCode: 0 };
  }

  const captures = opts.captures();
  if (command === "compare") {
    const widths = opts.required("widths").split(",").map(chunkValue);
    if (widths.length < 2 || widths.length > 8 || new Set(widths).size !== widths.length) {
      throw new Error("provide two to eight distinct chunk widths");
    }
    const results: string[] = [];
    for (const width of widths) {
      results.push(canonical(await loadNight(plan, captures, width)));
    }
    const same = results.every(result => result === results[0]);
    return { value: { same, widths }, exitCode: same ? 0 : 3 };
  }

  const chunk = chunkValue(opts.optional("chunk") ?? "65536");
  const review = await resolveDeskReview(plan, captures, chunk, opts);
  const desk = review as DeskReview;

  switch (command) {
    case "review": {
      const path = opts.optional("out");
      if (path) {
        await writeNew(path, JSON.stringify(review, null, 2) + "\n");
        return {
          value: {
            status: review.status,
            counts: review.counts,
            occlusion: desk.occlusion ? {
              binding: desk.occlusion.binding,
              joint: desk.exposure.regions.map(region => ({ region: region.region, jointMs: region.jointMs })),
            } : undefined,
            out: path,
          },
          exitCode: 0,
        };
      }
      return { value: review, exitCode: 0 };
    }
    case "issue": {
      const edition = makeEdition(plan, review);
      const out = opts.required("out");
      await writeNew(out, JSON.stringify(edition, null, 2) + "\n");
      const registryPath = opts.optional("registry");
      let history: { seq: number; registry: string } | undefined;
      if (registryPath) {
        const entry = await appendHistory(registryPath, {
          night: plan.night,
          editionDigest: edition.digest,
          planDigest: edition.planDigest,
          status: review.status,
          confirmed: edition.confirmed.length,
          counts: review.counts,
          regions: review.exposure.regions.map(region => ({
            region: region.region,
            jointMs: region.jointMs,
            periods: region.periods,
            stations: region.stations,
          })),
          occlusion: edition.occlusion,
        });
        history = { seq: entry.seq, registry: registryPath };
      }
      return {
        value: {
          digest: edition.digest,
          confirmed: edition.confirmed.length,
          occlusion: edition.occlusion,
          history,
        },
        exitCode: 0,
      };
    }
    case "verify": {
      const checked = verifyEdition(await jsonFile(opts.required("edition")), plan, review);
      return { value: checked, exitCode: checked.verified ? 0 : 3 };
    }
    case "explain": {
      const explanation = explain(review, opts.required("id"));
      const bytes = [];
      for (const ref of explanation.evidence) {
        bytes.push({ ...ref, hex: await inspectEvidence(ref, captures) });
      }
      const trace = (explanation.sighting as DeskSighting).occlusion ?? null;
      const occlusionBytes = [];
      for (const ref of trace?.references ?? []) {
        if (ref.source) {
          occlusionBytes.push({ ...ref, hex: await inspectSpanFile(ref.span, ref.source) });
        }
      }
      return { value: { ...explanation, bytes, occlusion: trace, occlusionBytes }, exitCode: 0 };
    }
    default:
      throw new Error("unsupported command " + command);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then(({ value, exitCode }) => {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
    process.exitCode = exitCode;
  }).catch((error: unknown) => {
    process.stderr.write(JSON.stringify({ error: (error as Error).message }) + "\n");
    process.exitCode = 2;
  });
}

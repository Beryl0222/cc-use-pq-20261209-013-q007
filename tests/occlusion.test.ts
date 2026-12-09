import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { frameBytes, sha256 } from "../src/wire/frames.js";
import { OcclusionIntake, readOcclusionLedger, type OcclusionLedger } from "../src/occlusion/intake.js";
import {
  DOCUMENT_KIND,
  buildView,
  confirmCorrections,
  intersectSpans,
  mergeSpans,
  parseDocument,
  subtractSpans,
  type Correction,
  type OcclusionNote,
} from "../src/occlusion/model.js";
import { applyOcclusion } from "../src/occlusion/overlay.js";
import { reviewNight } from "../src/ledger/night.js";
import { inspectSpanFile } from "../src/ledger/issue.js";
import { appendHistory, readHistory } from "../src/ledger/history.js";
import { capture, close, encode, epoch, open, plan, sky, standard, sync } from "./support.js";
import type { CaptureRecord } from "../src/station/schema.js";

const night = plan();

function note(overrides: Partial<OcclusionNote> = {}): OcclusionNote {
  return {
    type: "occlusion",
    id: "Pine-OCC-1",
    station: "Pine",
    device: "cam-Pine",
    officer: "op-lin",
    tick: 0,
    endTick: 10000,
    state: "closed",
    ...overrides,
  };
}

function correction(overrides: Partial<Correction> = {}): Correction {
  return {
    type: "correction",
    id: "Pine-COR-1",
    target: "Pine-OCC-1",
    station: "Pine",
    device: "cam-Pine",
    tick: 1500,
    endTick: 2500,
    action: "withdraw",
    ...overrides,
  };
}

const noteFrame = (value: OcclusionNote) => frameBytes(DOCUMENT_KIND.occlusion, value);
const correctionFrame = (value: Correction) => frameBytes(DOCUMENT_KIND.correction, value);

function chunks(buffer: Buffer, width: number): Buffer[] {
  const out: Buffer[] = [];
  for (let p = 0; p < buffer.length; p += width) {
    out.push(buffer.subarray(p, p + width));
  }
  return out;
}

function intake(bytes: Buffer, width = 1, p = night): OcclusionLedger {
  const reader = new OcclusionIntake(p);
  for (const chunk of chunks(bytes, width)) {
    reader.push(chunk);
  }
  return reader.finish();
}

function lensStreak(seq: number, tick: number, device: string, azimuth = 359, event = "arc"): CaptureRecord {
  return {
    type: "streak", seq, tick, event, azimuth, elevation: 30, pixels: 40, magnitude: 1.4, device,
  };
}

function twoLensPineBytes(): Buffer {
  return encode(
    open("Pine"),
    sync(1, 0),
    sky(2, 0, 10000),
    lensStreak(3, 2000, "cam-Pine", 359),
    lensStreak(4, 2002, "cam-Pine-2", 358, "second-lens"),
    sync(5, 10000),
    close(6, 10000),
  );
}

const storyNotes = (): OcclusionNote[] => [
  note(),
  note({ id: "Pine-OCC-2", officer: "op-zhou", state: "open" }),
  note({ id: "Pine-OCC-3", device: "cam-Pine-2", officer: "op-lin" }),
];
const storyCorrection = (): Correction => correction();
const storyWire = (): Buffer => Buffer.concat([
  ...storyNotes().map(noteFrame),
  correctionFrame(storyCorrection()),
]);

test("interval algebra merges, subtracts and intersects half-open spans", () => {
  assert.deepEqual(mergeSpans([{ from: 8, until: 9 }, { from: 0, until: 4 }, { from: 4, until: 8 }]),
    [{ from: 0, until: 9 }]);
  assert.deepEqual(subtractSpans([{ from: 0, until: 10000 }], [{ from: 1500, until: 2500 }]),
    [{ from: 0, until: 1500 }, { from: 2500, until: 10000 }]);
  assert.deepEqual(intersectSpans([{ from: 0, until: 100 }, { from: 200, until: 300 }], [{ from: 50, until: 250 }]),
    [{ from: 50, until: 100 }, { from: 200, until: 250 }]);
});

test("document frames use kind 6/7 and strict schema", () => {
  assert.deepEqual(parseDocument(6, note()), note());
  assert.deepEqual(parseDocument(7, storyCorrection()), storyCorrection());
  assert.throws(() => parseDocument(6, { ...note(), surprise: 1 }), /unknown fields/);
  assert.throws(() => parseDocument(7, correction({ action: "withdraw", state: "open" })), /replacement state/);
  assert.throws(() => parseDocument(7, correction({ action: "replace" })), /unsupported|state/);
  assert.throws(() => parseDocument(7, correction({ targetSha256: "nope" })), /SHA-256/);
  assert.throws(() => parseDocument(9, {}), /unsupported/);
});

test("the canonical story resolves a partial correction only on one lens and sub-period", () => {
  const ledger = intake(storyWire(), 1);
  assert.deepEqual(ledger.counts, {
    notes: 3, corrections: 1, applied: 1, unresolved: 0, rejected: 0, disputedSpans: 9000,
  });
  const camPine = ledger.view.lenses.find(lens => lens.station === "Pine" && lens.device === "cam-Pine")!;
  assert.deepEqual(camPine.openSpans, [{ from: 1500, until: 2500 }]);
  assert.deepEqual(camPine.closedSpans, []);
  assert.deepEqual(camPine.disputedSpans, [{ from: 0, until: 1500 }, { from: 2500, until: 10000 }]);
  const camTwo = ledger.view.lenses.find(lens => lens.station === "Pine" && lens.device === "cam-Pine-2")!;
  assert.deepEqual(camTwo.closedSpans, [{ from: 0, until: 10000 }]);
  const rawCamPine = ledger.rawView.lenses.find(lens => lens.station === "Pine" && lens.device === "cam-Pine")!;
  assert.deepEqual(rawCamPine.disputedSpans, [{ from: 0, until: 10000 }]);
  assert.equal(ledger.corrections[0]!.status, "applied");

  // 任意分块宽度得到同一裁决。
  for (const width of [2, 3, 31, 4096]) {
    const again = intake(storyWire(), width);
    assert.deepEqual(again.view, ledger.view, "width " + width);
    assert.deepEqual(again.rawView, ledger.rawView, "raw width " + width);
  }
});

test("correction is confirmed only after the referenced original record exists and matches", () => {
  const notes = storyNotes();
  // 校正先于原说明到达：finish 时统一确认，仍然生效。
  const ordered = Buffer.concat([correctionFrame(storyCorrection()), ...notes.map(noteFrame)]);
  assert.equal(intake(ordered, 1).counts.applied, 1);

  const missing = intake(Buffer.concat([...notes.map(noteFrame), correctionFrame(correction({ target: "NOPE" }))]), 1);
  assert.equal(missing.corrections[0]!.status, "unresolved");
  assert.equal(missing.corrections[0]!.reason, "target_missing");
  const stillDisputed = missing.view.lenses.find(l => l.device === "cam-Pine")!;
  assert.deepEqual(stillDisputed.disputedSpans, [{ from: 0, until: 10000 }]);

  const realDigest = sha256(noteFrame(notes[0]!));
  const matched = intake(Buffer.concat([noteFrame(notes[0]!), correctionFrame(correction({ targetSha256: realDigest }))]), 1);
  assert.equal(matched.corrections[0]!.status, "applied");

  const wrongDigest = intake(Buffer.concat([noteFrame(notes[0]!), correctionFrame(correction({ targetSha256: "0".repeat(64) }))]), 1);
  assert.equal(wrongDigest.corrections[0]!.status, "rejected");
  assert.equal(wrongDigest.corrections[0]!.reason, "target_digest_mismatch");

  const wrongScope = intake(Buffer.concat([noteFrame(notes[0]!), correctionFrame(correction({ tick: 100, endTick: 20000 }))]), 1);
  assert.equal(wrongScope.corrections[0]!.reason, "scope_outside_target");

  const wrongLens = intake(Buffer.concat([noteFrame(notes[0]!), correctionFrame(correction({ device: "cam-other" }))]), 1);
  assert.equal(wrongLens.corrections[0]!.reason, "device_mismatch");

  const resolutions = confirmCorrections(notes, [correction({ id: "c" })]);
  assert.equal(resolutions[0]!.status, "applied");
});

test("a truncated correction frame is never applied and cannot rewrite the view", () => {
  const full = storyWire();
  const corr = correctionFrame(storyCorrection());
  const notesWire = Buffer.concat(storyNotes().map(noteFrame));
  const brokenCorr = corr.subarray(0, corr.length - 3);
  const ledger = intake(Buffer.concat([notesWire, brokenCorr]), 1);
  assert.ok(ledger.faults.some(fault => fault.code === "truncated"));
  assert.equal(ledger.corrections.length, 0);
  const camPine = ledger.view.lenses.find(l => l.device === "cam-Pine")!;
  assert.deepEqual(camPine.disputedSpans, [{ from: 0, until: 10000 }]);
  assert.equal(ledger.counts.applied, 0);
});

test("same-id different-content note is quarantined like a sequence conflict", () => {
  const clash = note({ state: "open" });
  const ledger = intake(Buffer.concat([noteFrame(note()), noteFrame(clash)]), 1);
  assert.ok(ledger.faults.some(fault => fault.code === "note_id_conflict"));
  assert.equal(ledger.notes.length, 0);
  assert.equal(ledger.view.lenses.length, 0);
});

test("applyOcclusion changes eligibility, groups and regional joint duration with an audit trail", () => {
  const ledger = intake(storyWire(), 1);
  const captures = [
    capture("Pine", twoLensPineBytes(), 3, night),
    capture("Bluff", standard("Bluff", 2013, 1), 3, night),
    capture("West", standard("West", 2005, 359), 3, night),
  ];
  const base = reviewNight(night, captures);
  // 基线复核对象不被遮挡层涂改。
  assert.equal(base.counts.eligible, 4);
  assert.equal(base.screens.find(screen => screen.station === "Pine")!.sightings[0]!.state, "eligible");

  const desk = applyOcclusion(base, ledger, night);
  const trace = new Map(desk.occlusion.sightings.map(item => [item.id, item]));
  const pine3 = trace.get("Pine:3")!;
  assert.equal(pine3.device, "cam-Pine");
  assert.equal(pine3.deviceSource, "streak");
  assert.equal(pine3.beforeState, "occlusion_disputed");
  assert.equal(pine3.afterState, "eligible");
  assert.equal(pine3.changed, true);
  assert.ok(pine3.reasons.some(text => text.includes("待查")));
  assert.ok(pine3.reasons.some(text => text.includes("Pine-COR-1")));
  assert.ok(pine3.reasons.some(text => text.includes("共用")));
  const pine4 = trace.get("Pine:4")!;
  assert.equal(pine4.device, "cam-Pine-2");
  assert.equal(pine4.beforeState, "occlusion_closed");
  assert.equal(pine4.afterState, "occlusion_closed");

  assert.deepEqual(desk.counts, { eligible: 3, held: 1, confirmed: 1, isolated: 1, needsReview: 0 });
  const confirmed = desk.groups.find(group => group.state === "confirmed")!;
  assert.deepEqual(confirmed.members, ["Bluff:3", "Pine:3"]);
  assert.deepEqual(confirmed.stations, ["Bluff", "Pine"]);

  const ridge = desk.exposure.regions.find(region => region.region === "ridge-east")!;
  assert.equal(ridge.jointMs, 990);
  assert.deepEqual(ridge.periods, [{
    fromMs: epoch + 1505, untilMs: epoch + 2495, stations: ["Bluff", "Pine"],
  }]);
  const pineMeasures = desk.exposure.stations.find(station => station.station === "Pine")!;
  assert.deepEqual(pineMeasures.measures, [{ fromMs: epoch + 1505, untilMs: epoch + 2495 }]);
  // 改正前（无遮挡层的设备复核）公布口径仍是完整 9896ms。
  assert.equal(desk.occlusion.baseline.exposure.regions.find(r => r.region === "ridge-east")!.jointMs, 9896);
  assert.equal(base.counts.eligible, 4, "applyOcclusion must not mutate the base review");
});

test("overwriting the whole note with the correction would restore the optimistic 9896ms", () => {
  const fullCorrection = correction({ id: "Pine-COR-FULL", tick: 0, endTick: 10000 });
  const wire = Buffer.concat([...storyNotes().map(noteFrame), correctionFrame(fullCorrection)]);
  const ledger = intake(wire, 1);
  const captures = [
    capture("Pine", twoLensPineBytes(), 3, night),
    capture("Bluff", standard("Bluff", 2013, 1), 3, night),
    capture("West", standard("West", 2005, 359), 3, night),
  ];
  const desk = applyOcclusion(reviewNight(night, captures), ledger, night);
  const ridge = desk.exposure.regions.find(region => region.region === "ridge-east")!;
  assert.equal(ridge.jointMs, 9896, "blanket overwrite must not be conflated with the scoped correction");
  assert.equal(desk.counts.confirmed, 1);
});

test("same meteor on two lenses of one physical station is one station, not two", () => {
  const pine = encode(
    open("Pine"),
    sync(1, 0),
    sky(2, 0, 10000),
    lensStreak(3, 2000, "cam-Pine", 359, "arc"),
    lensStreak(4, 2001, "cam-Pine-2", 358, "arc"),
    sync(5, 10000),
    close(6, 10000),
  );
  const captures = [
    capture("Pine", pine, 3, night),
    capture("Bluff", standard("Bluff", 2013, 1), 3, night),
    capture("West", standard("West", 2005, 359), 3, night),
  ];
  const base = reviewNight(night, captures);
  // 同事件不同镜头不被当成同镜重发/异文。
  const pineScreen = base.screens.find(screen => screen.station === "Pine")!;
  assert.deepEqual(pineScreen.sightings.map(s => s.state), ["eligible", "eligible"]);
  const emptyLedger = new OcclusionIntake(night).finish();
  const desk = applyOcclusion(base, emptyLedger, night);
  const cluster = desk.occlusion.lensClusters.find(item => item.station === "Pine" && item.event === "arc")!;
  assert.deepEqual(cluster.devices, ["cam-Pine", "cam-Pine-2"]);
  assert.deepEqual(cluster.memberIds, ["Pine:3", "Pine:4"]);
  const group = desk.groups.find(g => g.members.includes("Pine:3") && g.members.includes("Pine:4"))!;
  assert.equal(group.state, "needs_review");
  assert.equal(group.reason, "competing_sightings");
  assert.deepEqual(group.stations, ["Bluff", "Pine"], "lenses must not be counted as stations");
  assert.equal(desk.exposure.stations.filter(s => s.station === "Pine").length, 1);
  assert.equal(desk.exposure.regions.find(r => r.region === "ridge-east")!.jointMs, 9896);
});

test("file-backed intake keeps per-file byte spans and evidence can be re-read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "occlusion-ledger-"));
  try {
    const notesPath = join(directory, "notes.wire");
    const corrPath = join(directory, "corr.wire");
    await writeFile(notesPath, Buffer.concat(storyNotes().map(noteFrame)));
    await writeFile(corrPath, correctionFrame(storyCorrection()));
    const ledger = await readOcclusionLedger([notesPath, corrPath], night, 1);
    assert.equal(ledger.counts.applied, 1);
    const corrRef = ledger.corrections[0]!.evidence;
    assert.equal(corrRef.source, corrPath);
    const hex = await inspectSpanFile(corrRef.span, corrPath);
    assert.equal(hex, correctionFrame(storyCorrection()).toString("hex"));
    const firstNote = ledger.notes[0]!.evidence;
    assert.equal(firstNote.source, notesPath);
    const noteBytes = storyNotes().map(noteFrame);
    assert.equal(await inspectSpanFile(firstNote.span, notesPath), noteBytes[0]!.toString("hex"));

    const historyPath = join(directory, "history.jsonl");
    await appendHistory(historyPath, {
      night: night.night, editionDigest: "a".repeat(64), planDigest: "b".repeat(64),
      status: "ready", confirmed: 1, counts: { confirmed: 1 },
      regions: [{ region: "ridge-east", jointMs: 990, periods: [], stations: ["Bluff", "Pine"] }],
      occlusion: ledgerCountsBinding(ledger),
    });
    await appendHistory(historyPath, {
      night: night.night, editionDigest: "c".repeat(64), planDigest: "b".repeat(64),
      status: "ready", confirmed: 1, counts: { confirmed: 1 },
      regions: [{ region: "ridge-east", jointMs: 9896, periods: [], stations: ["Bluff", "Pine"] }],
      occlusion: null,
    });
    const entries = await readHistory(historyPath);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.seq, 1);
    assert.equal(entries[1]!.seq, 2);
    assert.deepEqual(entries.map(e => e.regions[0]!.jointMs), [990, 9896]);
    assert.equal(entries[0]!.occlusion?.applied, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function ledgerCountsBinding(ledger: OcclusionLedger) {
  return {
    digest: "x", notes: ledger.counts.notes, corrections: ledger.counts.corrections,
    applied: ledger.counts.applied, unresolved: ledger.counts.unresolved, rejected: ledger.counts.rejected,
  };
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const root = fileURLToPath(new URL("../..", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "night-occlusion-accept-"));

function execute(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", cwd: root });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function okay(...args: string[]) {
  const result = execute(...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

try {
  const plan = ["--plan", "samples/occlusion/night-lenses.json"];
  const enc = async (entries: string, name: string) => {
    const path = join(scratch, name);
    const encoded = okay("encode", "--entries", entries, "--out", path);
    assert.ok(encoded.bytes > 100);
    return path;
  };

  const pineTwo = await enc("samples/occlusion/pine-two.json", "pine2.wire");
  const pineBase = await enc("samples/pine.json", "pine-base.wire");
  const bluff = await enc("samples/bluff.json", "bluff.wire");
  const west = await enc("samples/west.json", "west.wire");
  const notes = await enc("samples/occlusion/notes.json", "notes.wire");
  const corr = await enc("samples/occlusion/corrections.json", "corr.wire");

  // 损坏的校正流：砍掉尾段，校正帧读不完整。
  const corrBroken = join(scratch, "corr-broken.wire");
  const corrBytes = await readFile(corr);
  await writeFile(corrBroken, corrBytes.subarray(0, corrBytes.length - 3));

  const capturesTwo = [
    "--capture", "Pine=" + pineTwo,
    "--capture", "Bluff=" + bluff,
    "--capture", "West=" + west,
  ];
  const capturesBase = [
    "--capture", "Pine=" + pineBase,
    "--capture", "Bluff=" + bluff,
    "--capture", "West=" + west,
  ];

  // 流式接收分镜头说明与部分校正（chunk=1 逐字节分块），产出事务台账。
  const ledgerPath = join(scratch, "ledger.json");
  const intakeSummary = okay(
    "intake", ...plan,
    "--document", notes, "--document", corr,
    "--chunk", "1", "--out", ledgerPath,
  );
  assert.deepEqual(
    { notes: intakeSummary.notes, corrections: intakeSummary.corrections, applied: intakeSummary.applied, unresolved: intakeSummary.unresolved },
    { notes: 3, corrections: 1, applied: 1, unresolved: 0 },
  );
  assert.equal(intakeSummary.faults, 0);
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  assert.equal(ledger.night, "demo-night");
  assert.equal(ledger.corrections[0].status, "applied");

  // 台账命令可直接查原始记录与纠正内容。
  const ledgerView = okay("ledger", "--ledger", ledgerPath);
  assert.equal(ledgerView.counts.applied, 1);
  assert.equal(ledgerView.notes.length, 3);
  assert.equal(ledgerView.corrections[0].correction.target, "Pine-OCC-1");

  // 先公布一版不带遮挡校正的清单：Pine 单镜头原始样本，ridge 共同 9896ms。
  const baseEdition = join(scratch, "edition-base.json");
  const baseIssue = okay("issue", ...plan, ...capturesBase, "--chunk", "3", "--out", baseEdition,
    "--registry", join(scratch, "history.jsonl"));
  assert.equal(baseIssue.confirmed, 1);
  assert.equal(baseIssue.occlusion, null);
  const baseVerify = okay("verify", ...plan, ...capturesBase, "--chunk", "3", "--edition", baseEdition);
  assert.equal(baseVerify.verified, true);

  // 带校正的台席复核：改正前后状态、分组与区域共同时长随有效区间变化。
  const desk = okay("review", ...plan, ...capturesTwo, "--chunk", "1", "--occlusion", ledgerPath);
  assert.equal(desk.status, "ready");
  assert.deepEqual(desk.counts, { eligible: 3, held: 1, confirmed: 1, isolated: 1, needsReview: 0 });
  const ridge = desk.exposure.regions.find((r: { region: string }) => r.region === "ridge");
  assert.equal(ridge.jointMs, 990);
  assert.deepEqual(ridge.periods, [{
    fromMs: 1800000001505, untilMs: 1800000002495, stations: ["Bluff", "Pine"],
  }]);
  const group = desk.groups.find((g: { state: string }) => g.state === "confirmed");
  assert.deepEqual(group.members, ["Bluff:3", "Pine:3"]);
  assert.deepEqual(group.stations, ["Bluff", "Pine"]);

  const pineScreen = desk.screens.find((s: { station: string }) => s.station === "Pine");
  const pine3 = pineScreen.sightings.find((s: { id: string }) => s.id === "Pine:3");
  assert.equal(pine3.device, "cam-Pine");
  assert.equal(pine3.state, "eligible");
  assert.equal(pine3.occlusion.beforeState, "occlusion_disputed");
  assert.equal(pine3.occlusion.afterState, "eligible");
  assert.equal(pine3.occlusion.changed, true);
  assert.ok(pine3.occlusion.reasons.some((r: string) => r.includes("待查")));
  assert.ok(pine3.occlusion.reasons.some((r: string) => r.includes("Pine-COR-1")));
  assert.ok(pine3.occlusion.reasons.some((r: string) => r.includes("共用")));
  const pine4 = pineScreen.sightings.find((s: { id: string }) => s.id === "Pine:4");
  assert.equal(pine4.device, "cam-Pine-2");
  assert.equal(pine4.state, "occlusion_closed");
  assert.equal(pine4.occlusion.afterState, "occlusion_closed");

  assert.equal(desk.occlusion.binding.applied, 1);
  assert.equal(desk.occlusion.baseline.exposure.regions.find((r: { region: string }) => r.region === "ridge").jointMs, 9896);
  assert.equal(desk.occlusion.lensClusters.length, 0);

  // 台席核对一条观测改正前后为何可以/不能参与，并回查所有原帧字节。
  const clarity = okay("explain", ...plan, ...capturesTwo, "--chunk", "1", "--id", "Pine:3", "--occlusion", ledgerPath);
  assert.equal(clarity.occlusion.afterState, "eligible");
  assert.equal(clarity.bytes.length, 4);
  assert.ok(clarity.bytes.every((item: { hex: string }) => item.hex.startsWith("7e") && item.hex.endsWith("7e")));
  assert.ok(clarity.occlusionBytes.length >= 2);
  assert.ok(clarity.occlusionBytes.every((item: { hex: string }) => item.hex.startsWith("7e") && item.hex.endsWith("7e")));

  // 签发校正后清单并追加公布历史。
  const corrEdition = join(scratch, "edition-corr.json");
  const corrIssue = okay("issue", ...plan, ...capturesTwo, "--chunk", "3", "--occlusion", ledgerPath,
    "--out", corrEdition, "--registry", join(scratch, "history.jsonl"));
  assert.equal(corrIssue.confirmed, 1);
  assert.equal(corrIssue.occlusion.applied, 1);
  assert.equal(corrIssue.history.seq, 2);
  const corrVerify = okay("verify", ...plan, ...capturesTwo, "--chunk", "3", "--edition", corrEdition, "--occlusion", ledgerPath);
  assert.equal(corrVerify.verified, true);

  // 之前公布的时长可查：9896（改正前口径）与 990（校正后有效区间）。
  const history = okay("history", "--registry", join(scratch, "history.jsonl"));
  assert.equal(history.count, 2);
  assert.deepEqual(history.entries.map((e: { seq: number }) => e.seq), [1, 2]);
  assert.deepEqual(history.entries.map((e: { regions: { region: string; jointMs: number }[] }) =>
    e.regions.find(r => r.region === "ridge")!.jointMs), [9896, 990]);
  assert.equal(history.entries[0]!.occlusion, null);
  assert.ok(history.entries[1]!.occlusion.digest);

  // 篡改台账后清单验真必须失败并指出 occlusion 绑定。
  const tampered = JSON.parse(await readFile(ledgerPath, "utf8"));
  tampered.counts.applied = 0;
  const tamperedLedger = join(scratch, "ledger-tampered.json");
  await writeFile(tamperedLedger, JSON.stringify(tampered));
  const failed = execute("verify", ...plan, ...capturesTwo, "--edition", corrEdition, "--occlusion", tamperedLedger);
  assert.equal(failed.status, 3);
  assert.ok(JSON.parse(failed.stdout).reasons.includes("occlusion"));

  // 校正说明未读完整时不得改变复核状态：损坏校正不进台账，Pine:3 仍待查、共同统计为 0。
  const brokenLedger = join(scratch, "ledger-broken.json");
  const brokenSummary = okay("intake", ...plan, "--document", notes, "--document", corrBroken,
    "--chunk", "1", "--out", brokenLedger);
  assert.equal(brokenSummary.corrections, 0);
  assert.equal(brokenSummary.applied, 0);
  assert.ok(brokenSummary.faults >= 1);
  const brokenDesk = okay("review", ...plan, ...capturesTwo, "--chunk", "1", "--occlusion", brokenLedger);
  const brokenPine3 = brokenDesk.screens.find((s: { station: string }) => s.station === "Pine")
    .sightings.find((s: { id: string }) => s.id === "Pine:3");
  assert.equal(brokenPine3.state, "occlusion_disputed");
  assert.equal(brokenDesk.exposure.regions.find((r: { region: string }) => r.region === "ridge").jointMs, 0);
  assert.equal(brokenDesk.counts.confirmed, 0);

  console.log("分镜头遮挡流式接收、部分校正事务确认、改正前后核对、多镜头物理站去重、有效区间共同统计与公布历史可查通过");
} finally {
  await rm(scratch, { recursive: true, force: true });
}

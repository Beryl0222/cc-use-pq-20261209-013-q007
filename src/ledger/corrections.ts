/**
 * 台账侧兼容门面：遮挡说明与校正单的领域逻辑位于 src/occlusion/。
 * 台席复核叠加（applyOcclusion）见 ../occlusion/overlay.js，
 * 公布时长历史见 ./history.js。
 */
export * from "../occlusion/model.js";
export {
  OcclusionIntake,
  readOcclusionLedger,
  readOcclusionEntries,
  ledgerDigest,
} from "../occlusion/intake.js";
export type {
  OcclusionLedger,
  StoredNote,
  StoredCorrection,
  LedgerCorrection,
} from "../occlusion/intake.js";
export { appendHistory, readHistory } from "./history.js";
export type { HistoryEntry, HistoryInput, PublishedRegionDuration } from "./history.js";

/**
 * 校正单与遮挡裁决的便捷入口；主实现见 ./model.js 与 ./intake.js。
 */
export * from "./model.js";
export {
  OcclusionIntake,
  readOcclusionLedger,
  readOcclusionEntries,
  ledgerDigest,
} from "./intake.js";
export type {
  OcclusionLedger,
  StoredNote,
  StoredCorrection,
  LedgerCorrection,
  DocumentSource,
  DocumentEvidence,
} from "./intake.js";

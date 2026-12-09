import { appendFile, readFile } from "node:fs/promises";
import type { TimeSpan } from "../station/schema.js";
import type { OcclusionBinding } from "../occlusion/overlay.js";

/**
 * 每次签发清单时追加一条公布记录。JSONL 只增不改，因此“之前公布的时长”
 * 与当时的区域共同观测区间、清单摘要、遮挡校正绑定都可以随时回看。
 */
export interface PublishedRegionDuration {
  region: string;
  jointMs: number;
  periods: TimeSpan[];
  stations: string[];
}

export interface HistoryEntry {
  kind: "published";
  seq: number;
  issuedAt: string;
  night: string;
  editionDigest: string;
  planDigest: string;
  status: string;
  confirmed: number;
  counts: Record<string, number>;
  regions: PublishedRegionDuration[];
  occlusion: OcclusionBinding | null;
}

export interface HistoryInput {
  night: string;
  editionDigest: string;
  planDigest: string;
  status: string;
  confirmed: number;
  counts: Record<string, number>;
  regions: PublishedRegionDuration[];
  occlusion: OcclusionBinding | null;
  issuedAt?: string;
}

export async function readHistory(path: string): Promise<HistoryEntry[]> {
  const text = await readFile(path, "utf8");
  const entries: HistoryEntry[] = [];
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const entry = JSON.parse(trimmed) as HistoryEntry;
      if (entry.kind !== "published") {
        throw new Error("unexpected history entry kind");
      }
      entries.push(entry);
    } catch (error) {
      throw new Error("history line " + (index + 1) + " is not a valid published record: " + (error as Error).message);
    }
  }
  return entries;
}

export async function appendHistory(path: string, input: HistoryInput): Promise<HistoryEntry> {
  let seq = 1;
  try {
    const existing = await readHistory(path);
    seq = existing.length + 1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const entry: HistoryEntry = {
    kind: "published",
    seq,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
    ...input,
  };
  await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
  return entry;
}

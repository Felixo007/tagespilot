import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import {
  externalIdBelongsToUntisSource,
  type UntisSyncBatch,
} from "./untisAdapter";

export const MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY = 240;
export const MAX_UNTIS_INGEST_PAST_DAYS = 366;
export const MAX_UNTIS_INGEST_FUTURE_DAYS = 550;
// Keep an extra margin beyond the accepted ingest horizon so an in-flight
// snapshot cannot outlive the fence that makes it stale.
export const UNTIS_OBSERVATION_FENCE_RETENTION_DAYS =
  MAX_UNTIS_INGEST_PAST_DAYS + 2;

type UntisReadCtx = Pick<QueryCtx, "db">;

export async function listUntisPeriodsForSourceDate(
  ctx: UntisReadCtx,
  userId: Id<"users">,
  source: UntisSyncBatch["source"],
  dateKey: string,
  maximumRows = MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
) {
  const [indexedRows, legacyRows] = await Promise.all([
    ctx.db
      .query("untisPeriods")
      .withIndex("by_user_id_and_source_and_date_key", (q) =>
        q.eq("userId", userId).eq("source", source).eq("dateKey", dateKey),
      )
      .take(maximumRows + 1),
    ctx.db
      .query("untisPeriods")
      .withIndex("by_user_id_and_source_and_date_key", (q) =>
        q
          .eq("userId", userId)
          .eq("source", undefined)
          .eq("dateKey", dateKey),
      )
      .take(maximumRows * 2 + 1),
  ]);

  const rowsById = new Map(indexedRows.map((row) => [row._id, row]));
  for (const row of legacyRows) {
    if (
      row.source === undefined &&
      externalIdBelongsToUntisSource(row.externalId, source)
    ) {
      rowsById.set(row._id, row);
    }
  }
  const rows = [...rowsById.values()];
  return {
    rows,
    overflow:
      indexedRows.length > maximumRows ||
      legacyRows.length > maximumRows * 2 ||
      rows.length > maximumRows,
  };
}

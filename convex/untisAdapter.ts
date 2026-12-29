import { ConvexError, v } from "convex/values";

import {
  assertDateKey,
  assertMinute,
  assertNonEmptyString,
} from "./shared";
import {
  untisPeriodKindValidator,
  untisSourceValidator,
} from "./validators";
import { canonicalPayloadBytes } from "./payloadDigest";

/**
 * Stable boundary between the scheduler/storage layer and an Untis source.
 *
 * The production adapter belongs in a Convex action: it exchanges official
 * Platform credentials for a short-lived token, fetches timetable v3 and
 * deleted-periods with the same UTC cursor, and returns this normalized batch.
 * No client password or provider secret is part of this contract.
 */

export const MAX_UNTIS_PERIODS_PER_BATCH = 200;
export const MAX_UNTIS_DELETED_IDS_PER_BATCH = 200;
export const MAX_UNTIS_DATES_PER_BATCH = 2;
export const MAX_UNTIS_BATCH_BYTES = 512 * 1024;

export type NormalizedUntisPeriodKind =
  | "regular"
  | "cancelled"
  | "substitution"
  | "room_change"
  | "time_change"
  | "additional"
  | "moved"
  | "deleted";

export interface NormalizedUntisPeriod {
  externalId: string;
  lessonExternalId?: string;
  dateKey: string;
  kind: NormalizedUntisPeriodKind;
  subject: string;
  startMinute: number;
  endMinute: number;
  startAt: number;
  endAt: number;
  originalStartMinute?: number;
  originalEndMinute?: number;
  originalStartAt?: number;
  originalEndAt?: number;
  room?: string;
  originalRoom?: string;
  teacher?: string;
  originalTeacher?: string;
  statusText?: string;
  sourceVersion: number;
  sourceUpdatedAt: number;
  lastSyncCursor: string;
}

export interface UntisSyncBatch {
  source: "mock_untis" | "untis_platform_v3";
  cursorBefore: string;
  cursorCandidate: string;
  timetableSucceeded: boolean;
  deletedPeriodsSucceeded: boolean;
  periods: NormalizedUntisPeriod[];
  deletedExternalIds: string[];
  fetchedAt: number;
}

export const normalizedUntisPeriodValidator = v.object({
  externalId: v.string(),
  lessonExternalId: v.optional(v.string()),
  dateKey: v.string(),
  kind: untisPeriodKindValidator,
  subject: v.string(),
  startMinute: v.number(),
  endMinute: v.number(),
  startAt: v.number(),
  endAt: v.number(),
  originalStartMinute: v.optional(v.number()),
  originalEndMinute: v.optional(v.number()),
  originalStartAt: v.optional(v.number()),
  originalEndAt: v.optional(v.number()),
  room: v.optional(v.string()),
  originalRoom: v.optional(v.string()),
  teacher: v.optional(v.string()),
  originalTeacher: v.optional(v.string()),
  statusText: v.optional(v.string()),
  sourceVersion: v.number(),
  sourceUpdatedAt: v.number(),
  lastSyncCursor: v.string(),
});

export const untisSyncBatchValidator = v.object({
  source: untisSourceValidator,
  cursorBefore: v.string(),
  cursorCandidate: v.string(),
  timetableSucceeded: v.boolean(),
  deletedPeriodsSucceeded: v.boolean(),
  periods: v.array(normalizedUntisPeriodValidator),
  deletedExternalIds: v.array(v.string()),
  fetchedAt: v.number(),
});

function assertSafeTimestamp(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConvexError(`${label} muss ein g\u00fcltiger UTC-Zeitstempel sein.`);
  }
}

function assertOptionalString(
  value: string | undefined,
  label: string,
  maxLength: number,
) {
  if (value !== undefined) assertCanonicalString(value, label, maxLength);
}

function assertCanonicalString(
  value: string,
  label: string,
  maxLength: number,
) {
  const normalized = assertNonEmptyString(value, label, maxLength);
  if (normalized !== value) {
    throw new ConvexError(`${label} darf keine umgebenden Leerzeichen enthalten.`);
  }
  return normalized;
}

export function expectedExternalIdPrefix(source: UntisSyncBatch["source"]) {
  return source === "mock_untis" ? "mock:" : "untis_platform_v3:";
}

export function externalIdBelongsToUntisSource(
  externalId: string,
  source: UntisSyncBatch["source"],
) {
  return externalId.startsWith(expectedExternalIdPrefix(source));
}

export function nextMaterialSourceUpdatedAt(
  existingSourceUpdatedAt: number,
  incomingSourceUpdatedAt: number,
  observationTime: number,
) {
  return Math.max(
    existingSourceUpdatedAt + 1,
    incomingSourceUpdatedAt,
    observationTime,
  );
}

export function effectiveUntisObservedAt(
  sourceUpdatedAt: number,
  observedAt?: number,
) {
  return observedAt ?? sourceUpdatedAt;
}

export function isUntisObservationCurrent(
  sourceUpdatedAt: number,
  observedAt: number | undefined,
  incomingObservationTime: number,
) {
  return isUntisOperationCurrent(
    incomingObservationTime,
    undefined,
    effectiveUntisObservedAt(sourceUpdatedAt, observedAt),
  );
}

export function requiredUntisObservationAt(
  authoritativeObservedAt?: number,
  rowObservedAt?: number,
) {
  return Math.max(authoritativeObservedAt ?? 0, rowObservedAt ?? 0);
}

/**
 * Shared stale-operation gate. A day fence also protects IDs that are absent
 * from an authoritative snapshot and therefore have no row-level comparison.
 */
export function isUntisOperationCurrent(
  operationObservedAt: number,
  authoritativeObservedAt?: number,
  rowObservedAt?: number,
) {
  return (
    operationObservedAt >=
    requiredUntisObservationAt(authoritativeObservedAt, rowObservedAt)
  );
}

function assertSourceQualifiedExternalId(
  value: string,
  source: UntisSyncBatch["source"],
  label: string,
) {
  const externalId = assertCanonicalString(value, label, 512);
  if (!externalIdBelongsToUntisSource(externalId, source)) {
    throw new ConvexError(
      `${label} muss mit dem Namensraum der Quelle beginnen.`,
    );
  }
  return externalId;
}

function assertOptionalPair(
  first: number | undefined,
  second: number | undefined,
  firstLabel: string,
  secondLabel: string,
  validate: (value: number, label: string) => void,
) {
  if ((first === undefined) !== (second === undefined)) {
    throw new ConvexError(`${firstLabel} und ${secondLabel} m\u00fcssen gemeinsam gesetzt sein.`);
  }
  if (first !== undefined && second !== undefined) {
    validate(first, firstLabel);
    validate(second, secondLabel);
    if (second <= first) {
      throw new ConvexError(`${secondLabel} muss nach ${firstLabel} liegen.`);
    }
  }
}

/**
 * Applies limits and cross-field invariants that Convex value validators cannot
 * express. Every adapter batch is checked again inside the ingestion mutation.
 */
export function assertUntisSyncBatch(batch: UntisSyncBatch) {
  if (batch.periods.length > MAX_UNTIS_PERIODS_PER_BATCH) {
    throw new ConvexError(
      `Ein Untis-Batch darf h\u00f6chstens ${MAX_UNTIS_PERIODS_PER_BATCH} Perioden enthalten.`,
    );
  }
  if (batch.deletedExternalIds.length > MAX_UNTIS_DELETED_IDS_PER_BATCH) {
    throw new ConvexError(
      `Ein Untis-Batch darf h\u00f6chstens ${MAX_UNTIS_DELETED_IDS_PER_BATCH} gel\u00f6schte IDs enthalten.`,
    );
  }
  const cursorBefore = assertCanonicalString(
    batch.cursorBefore,
    "cursorBefore",
    256,
  );
  const cursorCandidate = assertCanonicalString(
    batch.cursorCandidate,
    "cursorCandidate",
    256,
  );
  assertSafeTimestamp(batch.fetchedAt, "fetchedAt");

  const periodIds = new Map<string, NormalizedUntisPeriodKind>();
  const periodDateKeys = new Set<string>();
  for (const period of batch.periods) {
    const externalId = assertSourceQualifiedExternalId(
      period.externalId,
      batch.source,
      "externalId",
    );
    if (periodIds.has(externalId)) {
      throw new ConvexError("Ein Untis-Batch enth\u00e4lt eine Periode mehrfach.");
    }
    periodIds.set(externalId, period.kind);

    assertOptionalString(period.lessonExternalId, "lessonExternalId", 512);
    periodDateKeys.add(assertDateKey(period.dateKey));
    if (periodDateKeys.size > MAX_UNTIS_DATES_PER_BATCH) {
      throw new ConvexError(
        `Ein atomarer Untis-Batch darf höchstens ${MAX_UNTIS_DATES_PER_BATCH} Kalendertage berühren.`,
      );
    }
    assertCanonicalString(period.subject, "subject", 160);
    assertMinute(period.startMinute, "startMinute");
    assertMinute(period.endMinute, "endMinute");
    if (period.endMinute <= period.startMinute) {
      throw new ConvexError("endMinute muss nach startMinute liegen.");
    }
    assertSafeTimestamp(period.startAt, "startAt");
    assertSafeTimestamp(period.endAt, "endAt");
    if (period.endAt <= period.startAt) {
      throw new ConvexError("endAt muss nach startAt liegen.");
    }
    assertOptionalPair(
      period.originalStartMinute,
      period.originalEndMinute,
      "originalStartMinute",
      "originalEndMinute",
      (value, label) => {
        assertMinute(value, label);
      },
    );
    assertOptionalPair(
      period.originalStartAt,
      period.originalEndAt,
      "originalStartAt",
      "originalEndAt",
      assertSafeTimestamp,
    );
    assertOptionalString(period.room, "room", 160);
    assertOptionalString(period.originalRoom, "originalRoom", 160);
    assertOptionalString(period.teacher, "teacher", 160);
    assertOptionalString(period.originalTeacher, "originalTeacher", 160);
    assertOptionalString(period.statusText, "statusText", 500);
    if (!Number.isSafeInteger(period.sourceVersion) || period.sourceVersion < 1) {
      throw new ConvexError("sourceVersion muss eine positive ganze Zahl sein.");
    }
    assertSafeTimestamp(period.sourceUpdatedAt, "sourceUpdatedAt");
    if (period.sourceUpdatedAt > batch.fetchedAt + 5 * 60 * 1000) {
      throw new ConvexError("sourceUpdatedAt darf nicht nach fetchedAt liegen.");
    }
    if (period.lastSyncCursor !== cursorCandidate) {
      throw new ConvexError(
        "Alle Perioden m\u00fcssen an cursorCandidate des Batches gebunden sein.",
      );
    }
  }

  const deletedIds = new Set<string>();
  for (const value of batch.deletedExternalIds) {
    const externalId = assertSourceQualifiedExternalId(
      value,
      batch.source,
      "deletedExternalId",
    );
    if (deletedIds.has(externalId)) {
      throw new ConvexError("deletedExternalIds enth\u00e4lt eine ID mehrfach.");
    }
    deletedIds.add(externalId);
    const periodKind = periodIds.get(externalId);
    if (periodKind !== undefined && periodKind !== "deleted") {
      throw new ConvexError(
        "Eine Periode darf nicht zugleich aktiv und als gel\u00f6scht geliefert werden.",
      );
    }
  }

  if (canonicalPayloadBytes(batch).byteLength > MAX_UNTIS_BATCH_BYTES) {
    throw new ConvexError(
      `Ein Untis-Batch darf höchstens ${MAX_UNTIS_BATCH_BYTES} UTF-8-Bytes enthalten.`,
    );
  }

  return { cursorBefore, cursorCandidate };
}

export function cursorAfterCompleteBatch(
  batch: Pick<
    UntisSyncBatch,
    | "cursorBefore"
    | "cursorCandidate"
    | "timetableSucceeded"
    | "deletedPeriodsSucceeded"
  >,
) {
  return batch.timetableSucceeded && batch.deletedPeriodsSucceeded
    ? batch.cursorCandidate
    : batch.cursorBefore;
}

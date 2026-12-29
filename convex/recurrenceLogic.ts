export type RecurrenceRuleValue = {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  daysOfWeek?: number[];
};

function parseDateKey(dateKey: string) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return { year, month, day };
}

function formatUtcDate(date: Date) {
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function utcDayNumber(dateKey: string) {
  const { year, month, day } = parseDateKey(dateKey);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDateKeyDays(dateKey: string, amount: number) {
  const { year, month, day } = parseDateKey(dateKey);
  return formatUtcDate(new Date(Date.UTC(year, month - 1, day + amount)));
}

function occurrenceAt(anchorDateKey: string, rule: RecurrenceRuleValue, index: number) {
  const { year, month, day } = parseDateKey(anchorDateKey);
  if (rule.frequency === "daily") {
    return addDateKeyDays(anchorDateKey, index * rule.interval);
  }
  if (rule.frequency === "monthly") {
    const monthIndex = month - 1 + index * rule.interval;
    const targetYear = year + Math.floor(monthIndex / 12);
    const targetMonthIndex = ((monthIndex % 12) + 12) % 12;
    const targetDay = Math.min(
      day,
      daysInMonth(targetYear, targetMonthIndex + 1),
    );
    return formatUtcDate(
      new Date(Date.UTC(targetYear, targetMonthIndex, targetDay)),
    );
  }
  if (rule.frequency === "yearly") {
    const targetYear = year + index * rule.interval;
    const targetDay = Math.min(day, daysInMonth(targetYear, month));
    return formatUtcDate(new Date(Date.UTC(targetYear, month - 1, targetDay)));
  }
  return addDateKeyDays(anchorDateKey, index * rule.interval * 7);
}

export function recurrenceDateKeys(
  anchorDateKey: string,
  rule: RecurrenceRuleValue,
  throughDateKey: string,
  limit = 400,
) {
  return recurrenceDateKeysInRange(
    anchorDateKey,
    rule,
    anchorDateKey,
    throughDateKey,
    limit,
  );
}

export function recurrenceDateKeysInRange(
  anchorDateKey: string,
  rule: RecurrenceRuleValue,
  fromDateKey: string,
  throughDateKey: string,
  limit = 400,
) {
  if (!Number.isInteger(rule.interval) || rule.interval < 1) {
    throw new Error("Recurrence interval must be a positive integer.");
  }
  if (limit < 1) return [];

  if (rule.frequency === "weekly" && (rule.daysOfWeek?.length ?? 0) > 0) {
    const allowedDays = new Set(rule.daysOfWeek);
    const dates: string[] = [];
    const firstOffset = Math.max(
      0,
      utcDayNumber(fromDateKey) - utcDayNumber(anchorDateKey),
    );
    for (
      let offset = firstOffset;
      dates.length < limit;
      offset += 1
    ) {
      const candidate = addDateKeyDays(anchorDateKey, offset);
      if (candidate > throughDateKey) break;
      const { year, month, day } = parseDateKey(candidate);
      const dayOfWeek = new Date(
        Date.UTC(year, month - 1, day),
      ).getUTCDay();
      const weekIndex = Math.floor(offset / 7);
      if (weekIndex % rule.interval === 0 && allowedDays.has(dayOfWeek)) {
        dates.push(candidate);
      }
    }
    return dates;
  }

  const dates: string[] = [];
  const anchor = parseDateKey(anchorDateKey);
  const from = parseDateKey(fromDateKey);
  const roughDistance =
    rule.frequency === "daily"
      ? Math.floor(
          (utcDayNumber(fromDateKey) - utcDayNumber(anchorDateKey)) /
            rule.interval,
        )
      : rule.frequency === "weekly"
        ? Math.floor(
            (utcDayNumber(fromDateKey) - utcDayNumber(anchorDateKey)) /
              (rule.interval * 7),
          )
        : rule.frequency === "monthly"
          ? Math.floor(
              ((from.year - anchor.year) * 12 + from.month - anchor.month) /
                rule.interval,
            )
          : Math.floor((from.year - anchor.year) / rule.interval);
  for (
    let index = Math.max(0, roughDistance - 1);
    dates.length < limit;
    index += 1
  ) {
    const candidate = occurrenceAt(anchorDateKey, rule, index);
    if (candidate > throughDateKey) break;
    if (candidate >= fromDateKey) dates.push(candidate);
  }
  return dates;
}

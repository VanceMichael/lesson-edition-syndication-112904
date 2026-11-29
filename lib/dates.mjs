// 日期只使用 ISO 日历日（YYYY-MM-DD），按 UTC 比较，避免本机时区影响。
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function toTime(value) {
  return isIsoDate(value) ? Date.parse(`${value}T00:00:00.000Z`) : Number.NaN;
}

export function compareDate(a, b) {
  return toTime(a) - toTime(b);
}

export function minDate(...values) {
  return values.filter(isIsoDate).sort(compareDate)[0] ?? null;
}

export function maxDate(...values) {
  const dates = values.filter(isIsoDate).sort(compareDate);
  return dates.at(-1) ?? null;
}

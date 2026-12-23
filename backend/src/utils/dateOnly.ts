const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

/** Normalize user input to a calendar date string (YYYY-MM-DD) without timezone conversion. */
export function normalizeDateOnlyInput(value: unknown): string | null {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const iso = raw.match(ISO_DATE_PREFIX);
  if (iso) return iso[1];

  const usSlash = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (usSlash) {
    const [, month, day, year] = usSlash;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }

  const usDash = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (usDash) {
    const [, month, day, year] = usDash;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }

  return null;
}

/** Serialize a DATE column value for JSON APIs as YYYY-MM-DD (no UTC day shift). */
export function formatDateOnlyForApi(value: unknown): string {
  if (value == null) return "";
  const raw = String(value).trim();
  if (!raw) return "";

  const iso = raw.match(ISO_DATE_PREFIX);
  if (iso) return iso[1];

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    const month = String(parsed.getMonth() + 1).padStart(2, "0");
    const day = String(parsed.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  return raw;
}

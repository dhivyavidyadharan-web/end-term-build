import Decimal from "decimal.js";

export const D = (v: Decimal.Value) => new Decimal(v);
export const ZERO = new Decimal(0);

/** Parse an unknown value to Decimal, or null (never guess). */
export function dOrNull(v: unknown): Decimal | null {
  if (v === null || v === undefined || v === "") return null;
  try {
    const d = new Decimal(v as Decimal.Value);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}

export const round2 = (d: Decimal) => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

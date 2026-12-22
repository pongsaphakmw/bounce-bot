import * as z from "zod";

/** The most one run, or one whole goal, may spend, in US cents. */
export const SpendLimitCentsSchema = z.number().int().min(1).max(100_000_00);

/** Cents for an amount such as "5" or "2,50". Blank is null; undefined is not an amount. */
export function parseUsdCents(text: string): number | null | undefined {
  const value = text.trim().replace(",", ".");
  if (!value) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return undefined;
  return Math.round(Number(value) * 100);
}

/** What a person typed as a spending limit. Blank is null, for none; undefined is not a limit. */
export function parseSpendLimit(text: string): number | null | undefined {
  const cents = parseUsdCents(text.trim().replace(/^\$/, ""));
  return cents === null ? null : SpendLimitCentsSchema.safeParse(cents).data;
}

/** A limit as the field that sets it shows it: "5", or "2.50". */
export function spendLimitText(cents: number | null | undefined): string {
  if (cents == null) return "";
  return (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2);
}

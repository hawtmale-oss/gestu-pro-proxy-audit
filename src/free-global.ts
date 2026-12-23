import type { Env } from "./config";
import { callLicenceMeter, hasLiveLicenceMeter } from "./licence-meter";

export const FREE_GLOBAL_SPEND_METER_ID = "global:free-spend";
/** Shared Free allowance for one UTC day, in micro-USD. */
export const DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD = 10_000_000;
/** Backwards-compatible alias for `DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD`. */
export const DEFAULT_FREE_GLOBAL_DAILY_CAP_MICRO_USD = DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD;

export function utcDayId(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function secondsUntilUtcMidnight(now: number): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

/**
 * Resolves the emergency daily Free spend guardrail in micro-USD.
 *
 * Precedence: `GESTU_FREE_EMERGENCY_DAILY_CAP_USD` -> legacy `GESTU_FREE_GLOBAL_DAILY_CAP_USD` ->
 * `DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD` ($10/day).
 *
 * Returning `0` disables the emergency guardrail (triggered explicitly by `"0"` or `"off"`).
 * Any other non-positive or unparseable value falls back to the safe default.
 */
export function freeGlobalDailyCapMicroUsd(env: Env): number {
  const bag = env as unknown as Record<string, string | undefined>;
  const rawString = (
    bag["GESTU_FREE_EMERGENCY_DAILY_CAP_USD"] ??
    bag["GESTU_FREE_GLOBAL_DAILY_CAP_USD"] ??
    ""
  ).trim();
  if (rawString === "") return DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD;
  if (rawString === "0" || rawString.toLowerCase() === "off") return 0;
  const parsed = Number.parseFloat(rawString);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.round(parsed * 1_000_000)
    : DEFAULT_FREE_EMERGENCY_DAILY_CAP_MICRO_USD;
}

export async function isFreeGlobalCapReached(env: Env, now: number): Promise<boolean> {
  const cap = freeGlobalDailyCapMicroUsd(env);
  if (cap <= 0) return false;
  if (!hasLiveLicenceMeter(env)) return !!env.GESTU_FREE_EMERGENCY_DAILY_CAP_USD;
  try {
    const spent = await callLicenceMeter<number>(env.LICENCE_METER, FREE_GLOBAL_SPEND_METER_ID, "getGlobalSpend", {
      dayId: utcDayId(now),
    });
    return spent >= cap;
  } catch (error) {
    console.error(`free-global: spend check failed (${error instanceof Error ? error.message : String(error)}) — pausing Free`);
    return true;
  }
}

export async function recordFreeGlobalSpend(env: Env, costMicroUsd: number, now: number): Promise<void> {
  if (!hasLiveLicenceMeter(env) || !(costMicroUsd > 0)) return;
  try {
    await callLicenceMeter(env.LICENCE_METER, FREE_GLOBAL_SPEND_METER_ID, "addGlobalSpend", {
      dayId: utcDayId(now),
      costMicroUsd,
    });
  } catch (error) {
    console.error(`free-global: spend record failed (${error instanceof Error ? error.message : String(error)})`);
  }
}

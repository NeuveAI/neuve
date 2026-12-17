import * as BigDecimal from "effect/BigDecimal";

const hundred = BigDecimal.fromBigInt(100n);

/** Subtract in decimal so a reported 0.877 leaves exactly 12.3% at a strict reserve. */
export function remainingPercent(utilization: number): number {
  const used = BigDecimal.multiply(
    hundred,
    BigDecimal.fromNumberUnsafe(utilization),
  );
  return BigDecimal.toNumberUnsafe(BigDecimal.subtract(hundred, used));
}

/** Only an observation from the last fifteen minutes can establish capacity. */
export function freshReport(
  observedAt: string | undefined,
  now: number,
): boolean {
  const age = observedAt ? now - Date.parse(observedAt) : Infinity;
  return age >= 0 && age <= 15 * 60_000;
}

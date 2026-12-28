/**
 * A done-when condition's overall status across the units that show it, excluding units
 * marked `required: false`. If any counted unit reads `not-met`, the status is `not-met`.
 * It is `met` only when at least one unit counts and all counted units read `met`.
 * Otherwise it is `no-evidence`. `digest` gives the same result in the batch digest's
 * words, where a partial result reads "met on n of m units".
 */
export const conditionOverall = (
  units: ReadonlyArray<{
    readonly status: string;
    readonly required?: boolean;
  }>,
) => {
  const required = units.filter((unit) => unit.required !== false);
  const met = required.filter((unit) => unit.status === "met").length;
  const status = required.some((unit) => unit.status === "not-met")
    ? "not-met"
    : met > 0 && met === required.length
      ? "met"
      : "no-evidence";
  return {
    status,
    digest:
      status === "no-evidence" && met > 0
        ? `met on ${met} of ${required.length} units`
        : status,
  } as const;
};

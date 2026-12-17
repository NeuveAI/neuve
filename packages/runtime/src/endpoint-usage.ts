import { z } from "zod";

const count = z.int().nonnegative();
const completion = z
  .object({
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count.nullish(),
    prompt_tokens_details: z
      .object({
        cached_tokens: count.nullish(),
        cache_write_tokens: count.nullish(),
      })
      .nullish(),
    completion_tokens_details: z
      .object({ reasoning_tokens: count.nullish() })
      .nullish(),
    prompt_cache_hit_tokens: count.nullish(),
    cached_tokens: count.nullish(),
  })
  .refine(
    (value) =>
      Number.isSafeInteger(value.prompt_tokens + value.completion_tokens) &&
      (value.total_tokens == null ||
        value.total_tokens === value.prompt_tokens + value.completion_tokens),
  )
  .transform((value) => ({
    input_tokens: value.prompt_tokens,
    output_tokens: value.completion_tokens,
    input_tokens_details: {
      cached_tokens:
        value.prompt_tokens_details?.cached_tokens ??
        value.prompt_cache_hit_tokens ??
        value.cached_tokens ??
        0,
      cache_write_tokens: value.prompt_tokens_details?.cache_write_tokens ?? 0,
    },
    output_tokens_details: {
      reasoning_tokens: value.completion_tokens_details?.reasoning_tokens ?? 0,
    },
  }))
  .refine(
    (value) =>
      value.input_tokens_details.cached_tokens +
        value.input_tokens_details.cache_write_tokens <=
        value.input_tokens &&
      value.output_tokens_details.reasoning_tokens <= value.output_tokens,
  );

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number | undefined;
  totalTokens: number;
};

/** Match pi's last usage event, including its alternate cache fields and per-choice reports. */
export function endpointUsage() {
  let report: z.output<typeof completion> | undefined;
  return {
    observe(event: unknown) {
      if (!event || typeof event !== "object") return false;
      const usage =
        ("usage" in event ? event.usage : undefined) ??
        ("choices" in event && Array.isArray(event.choices)
          ? event.choices[0]?.usage
          : undefined);
      if (usage == null) return false;
      report = completion.safeParse(usage).data;
      return true;
    },
    get report() {
      return report;
    },
    get complete() {
      return !!report && report.input_tokens > 0 && report.output_tokens > 0;
    },
    matches(usage: Usage) {
      return (
        !!report &&
        usage.cacheRead === report.input_tokens_details.cached_tokens &&
        usage.cacheWrite === report.input_tokens_details.cache_write_tokens &&
        usage.input ===
          report.input_tokens - usage.cacheRead - usage.cacheWrite &&
        usage.output === report.output_tokens &&
        (usage.reasoning ?? 0) ===
          report.output_tokens_details.reasoning_tokens &&
        usage.totalTokens === report.input_tokens + report.output_tokens
      );
    },
  };
}

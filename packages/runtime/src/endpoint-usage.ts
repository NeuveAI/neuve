import { z } from "zod";
import { endpointCostUsd, tokenCostUsd, type Rates } from "./routing.ts";

const count = z.int().nonnegative();
const agree = (...values: (number | null | undefined)[]) =>
  new Set(values.filter((v) => v != null)).size <= 1;

const completion = z
  .object({
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count.nullish(),
    prompt_tokens_details: z
      .object({
        cached_tokens: count.nullish(),
        cache_write_tokens: count.nullish(),
        cache_creation_tokens: count.nullish(),
      })
      .nullish(),
    completion_tokens_details: z
      .object({ reasoning_tokens: count.nullish() })
      .nullish(),
    prompt_cache_hit_tokens: count.nullish(),
    cached_tokens: count.nullish(),
    cache_read_input_tokens: count.nullish(),
    cache_creation_input_tokens: count.nullish(),
  })
  .refine((value) => {
    const details = value.prompt_tokens_details;
    const total = value.prompt_tokens + value.completion_tokens;
    return (
      Number.isSafeInteger(total) &&
      agree(total, value.total_tokens) &&
      agree(
        details?.cached_tokens,
        value.prompt_cache_hit_tokens,
        value.cached_tokens,
        value.cache_read_input_tokens,
      ) &&
      agree(
        details?.cache_write_tokens,
        details?.cache_creation_tokens,
        value.cache_creation_input_tokens,
      )
    );
  })
  .transform((value) => {
    const details = value.prompt_tokens_details;
    // Pi subtracts only its recognized cache fields. LiteLLM also supplies cache creation
    // under Anthropic names, still inside prompt_tokens on the Chat Completions wire.
    const sdkRead =
      details?.cached_tokens ??
      value.prompt_cache_hit_tokens ??
      value.cached_tokens;
    const sdkWrite = details?.cache_write_tokens;
    return {
      sdkRead: sdkRead ?? 0,
      sdkWrite: sdkWrite ?? 0,
      report: {
        input_tokens: value.prompt_tokens,
        output_tokens: value.completion_tokens,
        input_tokens_details: {
          cached_tokens: sdkRead ?? value.cache_read_input_tokens ?? 0,
          cache_write_tokens:
            sdkWrite ??
            details?.cache_creation_tokens ??
            value.cache_creation_input_tokens ??
            0,
        },
        output_tokens_details: {
          reasoning_tokens:
            value.completion_tokens_details?.reasoning_tokens ?? 0,
        },
      },
    };
  })
  .refine(
    ({ report }) =>
      report.input_tokens_details.cached_tokens +
        report.input_tokens_details.cache_write_tokens <=
        report.input_tokens &&
      report.output_tokens_details.reasoning_tokens <= report.output_tokens,
  );

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number | undefined;
  totalTokens: number;
};

const reported = z.object({ cost: z.number().nonnegative() });

/** The last non-null usage describes the whole call, even on a stream with running totals. */
export function endpointUsage() {
  let parsed: z.output<typeof completion> | undefined;
  let gatewayCost: number | undefined;
  let emitted = false;
  return {
    observe(event: unknown) {
      if (!event || typeof event !== "object") return false;
      const choice =
        "choices" in event && Array.isArray(event.choices)
          ? event.choices[0]
          : undefined;
      // The final event can have no choices. Keep only the fact that a prior delta produced output.
      const delta = choice?.delta;
      emitted ||= Boolean(
        delta?.content?.length ||
        delta?.reasoning_content?.length ||
        delta?.reasoning?.length ||
        delta?.reasoning_text?.length ||
        delta?.reasoning_details?.length ||
        delta?.tool_calls?.length ||
        delta?.function_call ||
        delta?.refusal?.length,
      );
      const usage =
        ("usage" in event ? event.usage : undefined) ?? choice?.usage;
      if (usage == null) return false;
      parsed = completion.safeParse(usage).data;
      gatewayCost = reported.safeParse(usage).data?.cost;
      return true;
    },
    get report() {
      return parsed?.report;
    },
    /** Both counters are required on the wire. An empty answer can still incur prompt charges. */
    get complete() {
      return (
        !!parsed?.report.input_tokens &&
        (!emitted || parsed.report.output_tokens > 0)
      );
    },
    /** Only LiteLLM identifies the units of its optional stream cost here. Headers can precede billing. */
    get liteLlmCostUsd() {
      return gatewayCost;
    },
    matches(usage: Usage) {
      if (!parsed) return false;
      const { report, sdkRead, sdkWrite } = parsed;
      const details = report.input_tokens_details;
      return (
        ((usage.cacheRead === sdkRead && usage.cacheWrite === sdkWrite) ||
          (usage.cacheRead === details.cached_tokens &&
            usage.cacheWrite === details.cache_write_tokens)) &&
        usage.input ===
          report.input_tokens - usage.cacheRead - usage.cacheWrite &&
        usage.output === report.output_tokens &&
        (usage.reasoning ?? 0) ===
          report.output_tokens_details.reasoning_tokens &&
        usage.totalTokens === report.input_tokens + report.output_tokens
      );
    },
    /** Reconcile pi's counters with the validated wire report before storage. Leave the raw event intact. */
    reconcile(
      usage: Usage & { cost: Rates & { total: number } },
      rates?: Rates | null,
    ) {
      if (!parsed || !this.matches(usage)) return false;
      const { input_tokens, input_tokens_details } = parsed.report;
      usage.cacheRead = input_tokens_details.cached_tokens;
      usage.cacheWrite = input_tokens_details.cache_write_tokens;
      usage.input = input_tokens - usage.cacheRead - usage.cacheWrite;
      if (!this.complete) {
        usage.cost = {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        };
      } else if (rates) {
        usage.cost = {
          input: tokenCostUsd([usage.input, rates.input]),
          output: tokenCostUsd([usage.output, rates.output]),
          cacheRead: tokenCostUsd([usage.cacheRead, rates.cacheRead]),
          cacheWrite: tokenCostUsd([usage.cacheWrite, rates.cacheWrite]),
          total: endpointCostUsd(rates, usage),
        };
      }
      return true;
    },
  };
}

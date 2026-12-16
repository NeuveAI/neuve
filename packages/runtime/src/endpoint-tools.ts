import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const fragment = z.object({
  index: z.int().nonnegative(),
  function: z.object({ arguments: z.string().nullish() }).nullish(),
});
const delta = z.object({ tool_calls: z.array(fragment).nullish() });
const chunk = z.object({
  choices: z.array(z.object({ delta: delta.nullish() })),
});

type Part = {
  type: string;
  id?: string;
  name?: string;
  arguments?: unknown;
};

const incomplete =
  "The server returned an incomplete tool call. No tools ran for this response.";
const repeated =
  "The server repeated a tool call. No tools ran for this response.";

/** Pi can repair incomplete JSON for streaming display. Check each original call before the turn can execute. */
export function endpointTools() {
  const inputs = new Map<number, string>();
  let invalid = false;
  return {
    observe(event: unknown) {
      if (!event || typeof event !== "object" || !("choices" in event)) return;
      const parsed = chunk.safeParse(event);
      if (!parsed.success) {
        invalid = true;
        return;
      }
      for (const call of parsed.data.choices[0]?.delta?.tool_calls ?? []) {
        inputs.set(
          call.index,
          (inputs.get(call.index) ?? "") + (call.function?.arguments ?? ""),
        );
      }
    },
    problem(message: { stopReason: string; content: readonly Part[] }) {
      const calls = message.content.filter((part) => part.type === "toolCall");
      if (!calls.length && !inputs.size && message.stopReason !== "toolUse")
        return;
      if (
        invalid ||
        !calls.length ||
        calls.length !== inputs.size ||
        message.stopReason !== "toolUse"
      )
        return incomplete;
      const previous: Part[] = [];
      for (const raw of inputs.values()) {
        const call = calls[previous.length]!;
        if (!call.id || !call.name) return incomplete;
        try {
          const value: unknown = JSON.parse(raw);
          if (
            !value ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            !isDeepStrictEqual(value, call.arguments)
          )
            return incomplete;
        } catch {
          return incomplete;
        }
        if (
          previous.some(
            (other) =>
              other.id === call.id ||
              (other.name === call.name &&
                isDeepStrictEqual(other.arguments, call.arguments)),
          )
        )
          return repeated;
        previous.push(call);
      }
    },
  };
}

import { definePolicyTask } from "../failure-policy.ts";

/**
 * An older build's review ran its lead searches as this task. Nothing creates it now; registered so
 * a stored one ends at once, and a review resumed across an upgrade is not held open by it.
 */
export const retiredLeadsTask = definePolicyTask<
  Record<string, unknown>,
  { readonly phase: "run" },
  null
>({
  name: "neuve.leads",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal",
          outcome: { status: "completed", result: null },
        }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({
        status: "terminal",
        outcome: { status: "aborted", reason: "stopped", result: null },
      }),
      context,
    );
  },
});

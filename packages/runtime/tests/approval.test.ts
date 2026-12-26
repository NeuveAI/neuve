import { expect, test } from "bun:test";
import { isRequestFor } from "../src/approval.ts";

test("a permission request matches its exact step id or work step id", () => {
  const request = { callId: "1" };

  expect(isRequestFor(request, "1")).toBe(true);
  expect(isRequestFor(request, "work-1")).toBe(true);

  // Matching only the end of the id would credit an answer to another step.
  expect(isRequestFor(request, "work-11")).toBe(false);
  expect(isRequestFor(request, "x1")).toBe(false);
});

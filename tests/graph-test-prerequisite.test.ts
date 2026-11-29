// Why: a check that runs without the Graph engine must fail, so `bun run check` can't pass by
// skipping Graph's cases.
import { afterEach, expect, test } from "bun:test";
import { graphTestPrerequisite } from "../scripts/graph-test-prerequisite.ts";

const saved = process.env.NEUVE_MODE;
const setMode = (value: string | undefined) => {
  if (value === undefined) delete process.env.NEUVE_MODE;
  else process.env.NEUVE_MODE = value;
};
afterEach(() => setMode(saved));

test.each([
  ["a package test run", undefined, true],
  ["a check", "check", false],
] as const)("a missing engine in %s skips: %p", (_run, mode, skip) => {
  setMode(mode);
  const prerequisite = graphTestPrerequisite({
    available: false,
    message: "no engine",
  });
  expect(prerequisite.skip).toBe(skip);
  expect(() => prerequisite.require()).toThrow("no engine");
});

test("a built engine never skips in a check", () => {
  setMode("check");
  const prerequisite = graphTestPrerequisite({
    available: true,
    message: "unused",
  });
  expect(prerequisite.skip).toBe(false);
  expect(() => prerequisite.require()).not.toThrow();
});

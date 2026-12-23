import { expect, test } from "bun:test"
import { Linter } from "eslint"

import { aceStateRules } from "../eslint/neuve-react-rules.js"

/** How many uses the rule reports in a file holding `code`. */
const reported = (code: string) => {
  const messages = new Linter().verify(code, aceStateRules, "src/part.tsx")
  expect(messages.filter((message) => message.fatal)).toEqual([])
  return messages.filter(
    (message) => message.ruleId === "neuve-state/no-react-state"
  ).length
}

// Why: a form the rule misses passes every check and nothing else would show
// it, and a listed file's count must go up with each new use, not each import.
test.each([
  ['import { useState } from "react"; useState(1); useState(2)', 2],
  ['import { useReducer as r } from "react"; r(f, 1); r(f, 2)', 2],
  ['import { "useState" as s } from "react"; s(1)', 1],
  ['import React from "react"; React.useState(1)', 1],
  ['import { default as R } from "react"; R.useState(1)', 1],
  ['import * as R from "react"; R["useState"](1)', 1],
  ['import * as R from "react"; R[`useState`](1)', 1],
  ['import * as R from "react"; R["use" + "State"](1)', 1],
  ['import * as R from "react"; R.default.useState(1)', 1],
  ['import * as R from "react"; const { useState: s } = R; s(1)', 1],
  ['import * as R from "react"; const { ...rest } = R', 1],
  ['import * as R from "react"; const Q = R; Q.useState(1)', 1],
  ['import * as R from "react"; (R as any).useState(1)', 1],
  ['import { useState } from "react"; export { useState }', 1],
  ['export { useState as s } from "react"', 1],
  ['export { default } from "react"', 1],
  ['export * from "react"', 1],
  ['const R = await import("react")', 1],
  ["const R = await import(`react`)", 1],
  ['const R = require("react")', 1],
  ['import R = require("react")', 1],
  ['/* eslint-disable */ import { useState } from "react"; useState(1)', 1],
])("a state hook is reported: %s", (code, uses) => {
  expect(reported(code)).toBe(uses)
})

test.each([
  'import { useMemo, type ReactNode } from "react"; useMemo(() => 1, [])',
  'import * as React from "react"; const { useRef } = React; const part: React.ReactNode = <React.Fragment><b /></React.Fragment>; React.useMemo(() => part, [])',
  'import type * as React from "react"; type Props = React.ComponentProps<"div">; const part = <b />',
  'import { useState } from "./state"; useState(1)',
])("other uses of React pass: %s", (code) => {
  expect(reported(code)).toBe(0)
})

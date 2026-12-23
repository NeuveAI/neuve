import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ESLint, Linter } from "eslint"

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
  ['import * as R from "react"; const { useState: s } = R; s(1); s(2)', 3],
  ['import * as R from "react"; const { ...rest } = R', 1],
  ['import * as R from "react"; const Q = R; Q.useState(1); Q.useState(2)', 3],
  ['import * as R from "react"; (R as any).useState(1)', 1],
  ['import { useState } from "react"; export { useState }', 1],
  ['export { useState as s } from "react"', 1],
  ['export { default } from "react"', 1],
  ['export * from "react"', 1],
  ['const R = await import("react")', 1],
  ["const R = await import(`react`)", 1],
  ['const { useState } = await import("react")', 1],
  ['const R = await import("react"); R.useState(1); R.useState(2)', 3],
  ['const R = require("react"); R.useState(1); R.useMemo(f, [])', 2],
  ['import { useState } from "react"; const s = useState; s(1); s(2)', 3],
  ['import * as R from "react"; const s = R.useState; s(1)', 2],
  ['import * as R from "react"; const { ...rest } = R; rest.useState(1)', 2],
  ['import * as R from "react"; var a = R; var b = a; var a = b', 3],
  ['(await import("react")).useState(1)', 1],
  ['import("react").then((R) => R.useState(1))', 1],
  ['const R = require("react")', 1],
  ['require("react").useState(1)', 1],
  ['import R = require("react")', 1],
  ['import * as R from "react"; import s = R.useState; s(1)', 2],
  ['import R from "react"; export import s = R.useReducer', 1],
  ['import * as R from "react"; import Q = R; Q.useState(1)', 2],
  ['/* eslint-disable */ import { useState } from "react"; useState(1)', 1],
])("a state hook is reported: %s", (code, uses) => {
  expect(reported(code)).toBe(uses)
})

test.each([
  'import { useMemo, type ReactNode } from "react"; useMemo(() => 1, [])',
  'import * as React from "react"; const { useRef } = React; const part: React.ReactNode = <React.Fragment><b /></React.Fragment>; React.useMemo(() => part, [])',
  'import type * as React from "react"; type Props = React.ComponentProps<"div">; const part = <b />',
  'import * as React from "react"; import Props = React.ComponentProps; import El = React.JSX.Element; const p: Props<"b"> = {}',
  'const { act } = await import("react"); act(() => 1)',
  'import { useState } from "./state"; useState(1)',
])("other uses of React pass: %s", (code) => {
  expect(reported(code)).toBe(0)
})

// Why: ESLint skips a file no configuration names, and a hook passed on from
// one would reach every other file unseen.
test.each(["src/a.mts", "src/a.cts", "src/a.jsx", "a.ts", "tests/a.tsx"])(
  "a hook passed on from %s is reported",
  async (filePath) => {
    const eslint = new ESLint({
      overrideConfigFile: true,
      overrideConfig: aceStateRules,
    })
    const [result] = await eslint.lintText('export { useState } from "react"', {
      filePath,
    })
    expect(result?.messages.map((message) => message.ruleId)).toEqual([
      "neuve-state/no-react-state",
    ])
  }
)

// Why: ESLint itself passes when a listed file is deleted, and a new file of
// that name would then use up its entry.
test("a listed file that is gone is reported until the list drops it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "state-list-"))
  try {
    const list = join(cwd, "eslint-suppressions.json")
    const gone = async (files: object) => {
      await writeFile(list, JSON.stringify(files))
      return new Linter({ cwd })
        .verify("", aceStateRules, join(cwd, "eslint.config.js"))
        .map((message) => message.message.split(" ")[0])
    }
    await writeFile(join(cwd, "kept.ts"), "")
    expect(await gone({ "kept.ts": {}, "deleted.ts": {} })).toEqual([
      "deleted.ts",
    ])
    expect(await gone({ "kept.ts": {} })).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

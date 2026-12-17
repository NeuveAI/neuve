// Why: a story run that fails while starting must release the Storybook build
// folder, the server and every Chrome it opened, and fail with its own error.
// It costs one Storybook build: the failure comes after the build, when the
// stories are read.
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"

import { findChrome } from "./chrome"
import { start } from "./stories"

const chrome = findChrome()
if (
  chrome === undefined &&
  (process.env.CI || process.env.NEUVE_MODE === "check")
)
  throw new Error("No Chrome found: install Google Chrome or set CHROME_BIN")

test.skipIf(chrome === undefined)(
  "a run that names no story it has releases what it opened",
  async () => {
    // The run's folders go to a temporary folder of this test's own.
    const scratch = mkdtempSync(join(tmpdir(), "neuve-stories-start-"))
    const saved = { TMPDIR: process.env.TMPDIR, STORIES: process.env.STORIES }
    process.env.TMPDIR = scratch
    process.env.STORIES = "no-such--story"
    try {
      await expect(start(chrome!, 1, 1)).rejects.toThrow(
        "no-such--story: no such story with a play function"
      )
      // Chrome's own scratch files may stay; the run's build and profiles may not.
      expect(
        readdirSync(scratch).filter((name) => name.startsWith("neuve-"))
      ).toEqual([])
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  300_000
)

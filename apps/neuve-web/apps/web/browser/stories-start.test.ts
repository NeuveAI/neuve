// Why: a story run that fails while starting must release the Storybook build
// folder, the server and every Chrome it opened, and fail with its own error.
// The run's case costs one Storybook build: the failure comes after the build,
// when the stories are read. A Chrome that fails to start costs no build.
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"

import { findChrome, launchChrome } from "./chrome"
import { start } from "./stories"

const chrome = findChrome()
if (
  chrome === undefined &&
  (process.env.CI || process.env.NEUVE_MODE === "check")
)
  throw new Error("No Chrome found: install Google Chrome or set CHROME_BIN")

/**
 * Runs `failing` with TMPDIR and `env` set to a folder of its own, then returns
 * the folders the run made there that are left: Chrome's own scratch files may
 * stay, the run's build and profiles may not.
 */
const leftBy = async (
  failing: (scratch: string) => Promise<unknown>,
  env: Record<string, string> = {}
) => {
  const scratch = mkdtempSync(join(tmpdir(), "neuve-stories-start-"))
  const names = ["TMPDIR", ...Object.keys(env)]
  const saved = names.map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, { TMPDIR: scratch, ...env })
  try {
    await failing(scratch)
    return readdirSync(scratch).filter((name) => name.startsWith("neuve-"))
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    rmSync(scratch, { recursive: true, force: true })
  }
}

test("a Chrome that cannot be started leaves no profile", async () => {
  expect(
    await leftBy(() =>
      expect(launchChrome(join(tmpdir(), "no-such-chrome"))).rejects.toThrow(
        "no-such-chrome"
      )
    )
  ).toEqual([])
})

test("a Chrome that exits before it listens leaves no profile", async () => {
  expect(
    await leftBy(async (scratch) => {
      const exits = join(scratch, "exits.sh")
      writeFileSync(exits, "#!/bin/sh\necho refused >&2\nexit 1\n")
      chmodSync(exits, 0o755)
      await expect(launchChrome(exits)).rejects.toThrow(
        "Chrome exited before it listened"
      )
    })
  ).toEqual([])
})

test.skipIf(chrome === undefined)(
  "a run that names no story it has releases what it opened",
  async () => {
    expect(
      await leftBy(
        () =>
          expect(start(chrome!, 1, 1)).rejects.toThrow(
            "no-such--story: no such story with a play function"
          ),
        { STORIES: "no-such--story" }
      )
    ).toEqual([])
  },
  300_000
)

// Why: a newer review that replaces the one on screen must not move the reader
// when the live stream reloads the page, and every other load must still follow the work (an old
// link, the first load, the server's render, a navigation, back and forward, a hard refresh). The
// router's cause cannot tell these apart on its own, so the root marks its reload; these tests pin
// the decision and that the mark lasts exactly as long as the reload, however it ends.
import { afterEach, expect, test } from "bun:test"

import { sameMark } from "@workspace/ui/neuve/states/live-status"

import {
  keepsPage,
  liveReload,
  liveReloadInFlight,
  pageMark,
} from "./live-reload"

const hadWindow = "window" in globalThis
afterEach(() => {
  if (!hadWindow) delete (globalThis as { window?: unknown }).window
})

/** As in the browser: the flag is read only where `window` exists. */
const inBrowser = () => {
  ;(globalThis as { window?: unknown }).window = globalThis
}

test("only the live reload, in the browser, of a route that stays matched keeps the page", () => {
  const causes = ["preload", "enter", "stay"] as const
  for (const client of [true, false])
    for (const live of [true, false])
      for (const cause of causes)
        expect(keepsPage({ client, liveReload: live, cause })).toBe(
          client && live && cause === "stay"
        )
})

test("the live reload's mark is set while it runs and cleared when it settles, on failure too", async () => {
  inBrowser()
  expect(liveReloadInFlight()).toBe(false)
  let during = false
  await liveReload(async () => {
    during = liveReloadInFlight()
  })
  expect(during).toBe(true)
  expect(liveReloadInFlight()).toBe(false)

  // A failed reload, and one that throws before it awaits anything.
  await expect(
    liveReload(() => Promise.reject(new Error("reload failed")))
  ).rejects.toThrow("reload failed")
  expect(liveReloadInFlight()).toBe(false)
  await expect(
    liveReload(() => {
      throw new Error("thrown at once")
    })
  ).rejects.toThrow("thrown at once")
  expect(liveReloadInFlight()).toBe(false)

  // Two that overlap: set until the last one settles.
  let release: () => void = () => undefined
  const first = liveReload(
    () => new Promise<void>((resolve) => (release = resolve))
  )
  await liveReload(async () => undefined)
  expect(liveReloadInFlight()).toBe(true)
  release()
  await first
  expect(liveReloadInFlight()).toBe(false)
})

test("a server render never reads the mark set", async () => {
  delete (globalThis as { window?: unknown }).window
  await liveReload(async () => {
    expect(liveReloadInFlight()).toBe(false)
  })
})

// Why: every navigation reads a new mark at the root, and a filter switch on the Reviews page reads
// no data. If the root compared the stream with its own mark, a Records change that a press
// interrupts (the press lands inside the reload's wait) would read as already loaded and never
// reload the page.
test("a press that interrupts a live reload leaves the page compared with the mark its data was read at, so it still reloads", () => {
  const read = { sequence: 41, jobs: "||" }
  const moved = { sequence: 42, jobs: "||" }
  // The data was read at 41; Records moved to 42; the press's navigation read 42 at the root.
  const page = { load: {}, start: undefined, live: read }
  expect(pageMark(page, moved)).toEqual(read)
  expect(sameMark(moved, pageMark(page, moved))).toBe(false)
  // A page whose data keeps no mark, or keeps none readable, is compared with the root's.
  expect(pageMark({ load: {} }, moved)).toEqual(moved)
  expect(pageMark(undefined, moved)).toEqual(moved)
  expect(pageMark({ live: "stale" }, moved)).toEqual(moved)
  // A page read where the store could not be read keeps that: nothing to follow.
  expect(pageMark({ live: null }, moved)).toBeNull()
})

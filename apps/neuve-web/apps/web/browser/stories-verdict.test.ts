// Why: Storybook's preview reports a story whose play threw as finished with
// success, so a runner that trusts that status passes broken checks. These
// play the preview's channel events in a real Chrome against the runner's
// page script and check the verdict it keeps.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { findChrome, launchChrome } from "./chrome"
import type { Browser, Tab } from "./chrome"
import { WATCH } from "./stories"

const chrome = findChrome()
if (
  chrome === undefined &&
  (process.env.CI || process.env.NEUVE_MODE === "check")
)
  throw new Error("No Chrome found: install Google Chrome or set CHROME_BIN")

/** A page that stands in for Storybook's preview: it sets the channel, then emits `events`. */
const PAGE = `<script>
  const handlers = {}
  window.__STORYBOOK_ADDONS_CHANNEL__ = {
    on: (name, handler) => { (handlers[name] ??= []).push(handler) },
  }
  const events = JSON.parse(new URLSearchParams(location.search).get("events"))
  for (const [name, payload] of events) for (const handler of handlers[name] ?? []) handler(payload)
</script>`

let browser: Browser | undefined
let tab: Tab
let server: ReturnType<typeof Bun.serve> | undefined

const verdictAfter = async (events: Array<[string, unknown]>) => {
  const url = new URL(`http://127.0.0.1:${server!.port}/iframe.html`)
  url.searchParams.set("id", "a--story")
  url.searchParams.set("events", JSON.stringify(events))
  await tab.navigate(url.href)
  // navigate returns before the new page commits: wait for this page itself,
  // not a state the previous one also meets.
  await tab.until(
    `location.href === ${JSON.stringify(url.href)} && document.readyState === "complete"`,
    "the page loads"
  )
  return tab.evaluate("window.__verdict ?? null")
}

describe.skipIf(chrome === undefined)("the runner's verdict on a story", () => {
  beforeAll(async () => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(PAGE, { headers: { "content-type": "text/html" } }),
    })
    browser = await launchChrome(chrome!)
    tab = await browser.open("about:blank", WATCH)
  })

  afterAll(async () => {
    await browser?.close()
    await server?.stop(true)
  })

  test("a play that threw fails though Storybook reports success", async () => {
    expect(
      await verdictAfter([
        [
          "playFunctionThrewException",
          { name: "AssertionError", message: "expected 1 to be 2" },
        ],
        [
          "storyFinished",
          { storyId: "a--story", status: "success", reporters: [] },
        ],
      ])
    ).toEqual({
      id: "a--story",
      status: "error",
      errors: ["AssertionError: expected 1 to be 2"],
    })
  })

  test("errors the play left unhandled fail it", async () => {
    expect(
      await verdictAfter([
        [
          "unhandledErrorsWhilePlaying",
          [{ name: "TypeError", message: "x is undefined" }],
        ],
        [
          "storyFinished",
          { storyId: "a--story", status: "error", reporters: [] },
        ],
      ])
    ).toMatchObject({ status: "error", errors: ["TypeError: x is undefined"] })
  })

  test("a missing story fails without a finish", async () => {
    expect(await verdictAfter([["storyMissing", "a--story"]])).toEqual({
      id: "a--story",
      status: "error",
      errors: ["storyMissing: a--story"],
    })
  })

  test("only the story's own finish ends it", async () => {
    expect(
      await verdictAfter([
        [
          "storyFinished",
          { storyId: "another--story", status: "success", reporters: [] },
        ],
      ])
    ).toBeNull()
  })

  test("a play that passed passes", async () => {
    expect(
      await verdictAfter([
        [
          "storyFinished",
          { storyId: "a--story", status: "success", reporters: [] },
        ],
      ])
    ).toEqual({ id: "a--story", status: "success", errors: [] })
  })
})

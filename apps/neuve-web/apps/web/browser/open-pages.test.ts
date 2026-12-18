// Why: Chrome gives one host six HTTP/1.1 connections, shared by every tab, and each page that
// holds its live-updates stream keeps one. Only a real browser shows that limit, so these drive
// Chrome against the built desk: many pages open, one tab through many pages with Back and
// Forward, a change reaching the page in front and a page returned to, and the page comparing
// the stream's mark with the one its own data was read at. The waiting card's heading sits centred
// against Open next at desktop and phone widths: only a laid-out page shows where it sits.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { findChrome, launchChrome } from "./chrome"
import type { Browser, Tab } from "./chrome"
import { buildDesk, scratchRepository, serveDesk } from "./desk"
import type { Desk } from "./desk"

const chrome = findChrome()
if (chrome === undefined) {
  const message =
    "No Chrome found: install Google Chrome or set CHROME_BIN to run the browser tests"
  if (process.env.CI || process.env.NEUVE_MODE === "check")
    throw new Error(message)
  console.warn(`[browser] ${message}; skipping them`)
}

/**
 * Run in every page before its own scripts: counts the page's streams still
 * open, and notes whether the status ever said "Reconnecting".
 */
const WATCH = `(() => {
  const streams = []
  const Native = window.EventSource
  window.EventSource = class extends Native {
    constructor(...args) { super(...args); streams.push(this) }
  }
  window.__openStreams = () => streams.filter((s) => s.readyState !== Native.CLOSED).length
  window.__sawReconnecting = false
  new MutationObserver(() => {
    for (const status of document.querySelectorAll("[role=status]"))
      if (status.textContent.includes("Reconnecting")) window.__sawReconnecting = true
  }).observe(document, { subtree: true, childList: true, characterData: true })
})()`

/** The router has settled on the page's address. */
const SETTLED = `document.readyState === "complete" && window.__TSR_ROUTER__?.state.status === "idle" && window.__TSR_ROUTER__.state.resolvedLocation?.href === window.__TSR_ROUTER__.state.location.href`
const radio = (label: string) =>
  `[...document.querySelectorAll("[role=radio]")].find((r) => r.textContent.startsWith(${JSON.stringify(label)}))`
/** The count the All filter shows, as "All, <n>". */
const allShows = (count: number) =>
  `${radio("All")}?.textContent === "All, ${count}"`
const LIVE = `[...document.querySelectorAll("[role=status]")].some((s) => s.textContent.includes("Live"))`

let desk: Desk
let repository: Awaited<ReturnType<typeof scratchRepository>>
let browser: Browser | undefined
/** Reviews landed so far: what the All filter counts. */
let landed = 0

const land = async () => {
  await repository.land()
  landed += 1
}

/** Opens `path`, read against the desk's address, in a new tab in front and waits for it to settle. */
const open = async (path: string, what: string) => {
  const tab = await browser!.open(new URL(path, desk.url).href, WATCH)
  await tab.until(SETTLED, what)
  return tab
}

describe.skipIf(chrome === undefined)("the built desk in Chrome", () => {
  beforeAll(async () => {
    await buildDesk()
    repository = await scratchRepository()
    await land()
    desk = await serveDesk(repository.directory)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await desk?.stop()
    repository?.remove()
  })

  const fresh = async () => {
    await browser?.close()
    browser = await launchChrome(chrome!)
  }

  test("with ten pages open, a new page, a press and a navigation each finish", async () => {
    await fresh()
    let front!: Tab
    for (let page = 1; page <= 10; page += 1)
      front = await open("?filter=all", `page ${page} of 10 loads`)

    await front.evaluate(`${radio("Waiting on you")}.click()`)
    await front.until(
      `${SETTLED} && location.search === "" && ${radio("Waiting on you")}.getAttribute("aria-checked") === "true"`,
      "a press on Waiting on you settles"
    )
    await front.evaluate(`${radio("All")}.click()`)
    await front.until(
      `${SETTLED} && location.search === "?filter=all"`,
      "a press on All settles"
    )
    await front.evaluate(
      `document.querySelector("#reviews a[href*='/batch/']").click()`
    )
    await front.until(
      `${SETTLED} && location.pathname.includes("/batch/") && ${LIVE}`,
      "a navigation to a batch settles and follows the stream"
    )
    await open("?filter=all", "an eleventh page loads")
  }, 120_000)

  test("one tab through fifteen pages, then Back and Forward, never stalls", async () => {
    await fresh()
    const tab = await open("?filter=all", "the reviews load")
    const links = await tab.evaluate<string[]>(
      `[...document.querySelectorAll("#reviews a")].map((a) => a.getAttribute("href"))`
    )
    const pages = [
      desk.url,
      `${desk.url}?filter=all`,
      ...links.map((href) => new URL(href, desk.url).href),
    ]
    const visited = [`${desk.url}?filter=all`]
    for (let step = 0; visited.length < 15; step += 1) {
      const url = pages[step % pages.length]!
      await tab.navigate(url)
      await tab.until(
        `location.href === ${JSON.stringify(url)} && ${SETTLED}`,
        `page ${visited.length + 1} of 15 loads`
      )
      visited.push(url)
    }
    for (let back = visited.length - 2; back >= 0; back -= 1) {
      await tab.go(-1)
      await tab.until(
        `location.href === ${JSON.stringify(visited[back])} && ${SETTLED}`,
        `Back to page ${back + 1} settles`
      )
    }
    for (let forward = 1; forward < visited.length; forward += 1) {
      await tab.go(1)
      await tab.until(
        `location.href === ${JSON.stringify(visited[forward])} && ${SETTLED}`,
        `Forward to page ${forward + 1} settles`
      )
    }
  }, 120_000)

  test("a change reaches the page in front, and a page returned to catches up with no flash of Reconnecting", async () => {
    await fresh()
    const list = await open("?filter=all", "the reviews load")
    await list.until(allShows(landed), "the list counts every review")
    await land()
    await list.until(
      allShows(landed),
      "a review landing shows on the page in front"
    )

    const batch = await open(
      await list.evaluate<string>(
        `document.querySelector("#reviews a[href*='/batch/']").getAttribute("href")`
      ),
      "a batch loads in another tab"
    )
    await batch.until(LIVE, "the batch follows the stream")
    // Switching back and forth quickly: each switch fires several events.
    for (let round = 0; round < 5; round += 1) {
      await list.front()
      await batch.front()
    }
    await batch.until(
      `${LIVE} && window.__openStreams() === 1`,
      "the page in front holds one stream"
    )
    expect(await list.evaluate("window.__openStreams()")).toBe(0)

    await land()
    await list.front()
    await list.until(
      allShows(landed),
      "the page returned to shows the review that landed while it was hidden"
    )
    expect(await list.evaluate("window.__openStreams()")).toBe(1)
    expect(await batch.evaluate("window.__openStreams()")).toBe(0)
    await batch.front()
    await batch.until(LIVE, "the batch returned to says Live")
    expect(await batch.evaluate("window.__sawReconnecting")).toBe(false)
  }, 120_000)

  test("a page compares the stream's mark with the one its own data was read at", async () => {
    await fresh()
    const list = await open("", "the reviews load")
    const counted = landed
    await list.until(allShows(counted), "the list counts every review")
    await open("", "another tab loads in front")
    // Hidden, the list follows nothing. A switch then reads Records' newer mark and no data, so
    // only the mark the list was read at tells it that its data is older.
    await land()
    await list.evaluate(`${radio("All")}.click()`)
    await list.until(
      `${SETTLED} && location.search === "?filter=all"`,
      "the switch settles in the hidden tab"
    )
    expect(await list.evaluate(allShows(counted))).toBe(true)
    await list.front()
    await list.until(
      allShows(landed),
      "the list returned to reloads for the review that landed"
    )
  }, 120_000)

  test("the waiting card's heading sits centred, beside Open next or above it", async () => {
    await fresh()
    // A review of a commit only a side branch holds still waits on the person.
    const git = (...args: string[]) =>
      Bun.spawnSync([
        "git",
        "-C",
        repository.directory,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ])
    git("checkout", "--quiet", "-b", "side")
    git("commit", "--quiet", "--allow-empty", "-m", "side")
    await land()
    const card = await open("", "the waiting list loads")
    await card.until(
      `document.querySelector("section[aria-label='Waiting on you'] a")`,
      "the card offers Open next"
    )
    // Pixels from the card's edges to its content, and between the heading's and the button's
    // middles when they share a row.
    const MEASURE = `(() => {
      const card = document.querySelector("section[aria-label='Waiting on you']")
      const box = card.getBoundingClientRect()
      const [heading, next] = [card.querySelector("p"), card.querySelector("a")].map((e) => e.getBoundingClientRect())
      const middle = (r) => r.top + r.height / 2
      return {
        above: Math.round(Math.min(heading.top, next.top) - box.top),
        below: Math.round(box.bottom - Math.max(heading.bottom, next.bottom)),
        offset: next.top < heading.bottom ? Math.round(Math.abs(middle(heading) - middle(next))) : 0,
        lines: Math.round(heading.height / parseFloat(getComputedStyle(card.querySelector("p")).lineHeight)),
      }
    })()`
    for (const width of [1280, 375, 300]) {
      await card.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 800,
        deviceScaleFactor: 1,
        mobile: width < 600,
      })
      const at = await card.evaluate<{
        above: number
        below: number
        offset: number
        lines: number
      }>(MEASURE)
      expect({ width, above: at.above, offset: at.offset }).toEqual({
        width,
        above: at.below,
        offset: 0,
      })
      if (width === 300) expect(at.lines).toBe(2)
    }
  }, 120_000)
})

// Why: Chrome gives one host six HTTP/1.1 connections, shared by every tab, and each page that
// holds its live-updates stream keeps one. Only a real browser shows that limit, so these drive
// Chrome against the built desk: many pages open, one tab through many pages with Back and
// Forward, a change reaching the page in front and a page returned to, and the page comparing
// the stream's mark with the one its own data was read at. The waiting card's heading sits centred
// against Open next at desktop and phone widths: only a laid-out page shows where it sits. Find
// is worked by real key presses through the app's own router, Records and diff: a link that goes
// nowhere or a file that never scrolls into view shows only here. End and Home need real wrapped
// lines, whose heights are known only once drawn.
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

const DESK = `document.querySelector("[data-desk-scroll]")`
/** The page's transition no longer covers the desk, so it takes a press. */
const UNCOVERED = `${DESK}.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))`
const fileCard = (path: string) =>
  `document.querySelector('[data-file-card="${path}"]')`
/** Pixels from the top of the desk to an element. */
const below = (element: string) =>
  `(${element}.getBoundingClientRect().top - ${DESK}.getBoundingClientRect().top)`
const drawnLine = (path: string, number: number) =>
  `${fileCard(path)}?.querySelector("diffs-container")?.shadowRoot?.querySelector('[data-line="${number}"]')`
/** Presses the pointer `dx` right of and `dy` below an element's top left corner. */
const pressAt = async (
  tab: Tab,
  element: string,
  dx: number,
  dy: number,
  options: { clickCount?: number; modifiers?: number } = {}
) => {
  const at = await tab.evaluate<object>(
    `(({ x, y }) => ({ x: x + ${dx}, y: y + ${dy} }))(${element}.getBoundingClientRect())`
  )
  for (const type of ["mousePressed", "mouseReleased"])
    await tab.send("Input.dispatchMouseEvent", {
      type,
      ...at,
      button: "left",
      clickCount: 1,
      ...options,
    })
}
/** What `read` gives once the desk has kept its place and height for 20 frames. */
const settled = (tab: Tab, read: string) =>
  tab.evaluate<number>(`new Promise((resolve) => {
    let last = "", still = 0
    const look = () => {
      const now = JSON.stringify([${DESK}.scrollTop, ${DESK}.scrollHeight, ${read}])
      still = now === last ? still + 1 : 0
      last = now
      if (still === 20) resolve(${read})
      else requestAnimationFrame(look)
    }
    look()
  })`)

/**
 * TEMPORARY: notes the desk's scroll geometry and who asked for each scroll,
 * until `__stopTrace` puts the desk back and gives the notes.
 */
const TRACE = `(() => {
  const root = ${DESK}, seen = [], start = performance.now()
  const round = (n) => Math.round(n * 100) / 100
  let last = ""
  const note = (kind, asked = "-", from = "-") => {
    const active = document.activeElement
    const file = [...root.querySelectorAll("[data-file-card]")].findIndex((card) => card.contains(active))
    const focus = active === root ? "desk" : root.contains(active) ? "file" + file : "outside"
    const virtualizer = window.__INSTANCE
    const held = virtualizer?.getRoot() === root && virtualizer.held ? round(virtualizer.held.top) : "-"
    const now = [kind, asked, from, round(root.scrollTop), root.scrollHeight, root.clientHeight, held, focus].join(" ")
    if (now !== last) seen.push(round(performance.now() - start) + " " + now)
    last = now
  }
  root.scrollTo = (...args) => {
    const from = round(root.scrollTop)
    Element.prototype.scrollTo.apply(root, args)
    const caller = new Error().stack.match(/applyScrollFix|followHeld|scrollToElement/)?.[0] ?? "other"
    note(caller + ":" + args[0]?.behavior, round(args[0]?.top), from)
  }
  const listening = new AbortController()
  for (const type of ["keydown", "scroll", "scrollend"])
    root.addEventListener(type, (event) => {
      if (type === "keydown" || event.target === root) note(type)
    }, { capture: true, passive: true, signal: listening.signal })
  const sizes = new ResizeObserver(() => note("size"))
  for (const element of [root, ...root.children]) sizes.observe(element)
  window.__note = note
  window.__stopTrace = () => {
    delete root.scrollTo
    listening.abort()
    sizes.disconnect()
    delete window.__note
    delete window.__stopTrace
    return seen
  }
})()`

let desk: Desk | undefined
let repository: Awaited<ReturnType<typeof scratchRepository>> | undefined
let browser: Browser | undefined
/** Reviews landed so far: what the All filter counts. */
let landed = 0

const land = async () => {
  await repository!.land()
  landed += 1
}

/** Opens `path`, read against the desk's address, in a new tab in front and waits for it to settle. */
const open = async (path: string, what: string) => {
  const tab = await browser!.open(new URL(path, desk!.url).href, WATCH)
  await tab.until(SETTLED, what)
  return tab
}

/** ⌘ on a Mac and Ctrl elsewhere, as Chrome numbers modifiers. */
const MOD = process.platform === "darwin" ? 4 : 2
const FIELD = `document.querySelector("[role=dialog] [role=combobox]")`
/** Each result's title, its first line. */
const ROWS = `[...document.querySelectorAll("[role=option]")].map((row) => row.innerText.split("\\n")[0])`
/** The result the field announces as highlighted: the one Enter opens. */
const ACTIVE = `document.getElementById(${FIELD}?.getAttribute("aria-activedescendant"))`
const highlighted = (text: string) =>
  `${ACTIVE}?.ariaSelected === "true" && ${ACTIVE}.textContent.includes(${JSON.stringify(text)})`
/** A batch overview has settled, with Find closed. */
const BATCH = `${SETTLED} && !${FIELD} && location.pathname.includes("/batch/")`
/** The desk of the unit titled `title` has settled, with Find closed. */
const deskOf = (title: string) =>
  `${SETTLED} && !${FIELD} && document.querySelector("main h1")?.textContent.includes(${JSON.stringify(title)})`

/** Opens the newest review's batch and works Find there by real key presses. */
const openToFind = async () => {
  const tab = await open("?filter=all", "the reviews load")
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true })
  await tab.evaluate(
    `document.querySelector("#reviews a[href*='/batch/']").click()`
  )
  // Only a header React has taken over says Live, so from here it answers keys.
  await tab.until(`${BATCH} && ${LIVE}`, "the newest review's batch is live")
  const press = async (key: string, code: number, modifiers = 0) => {
    const event = { key, windowsVirtualKeyCode: code, modifiers }
    await tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event })
    if (key === "Enter" && modifiers === 0)
      await tab.send("Input.dispatchKeyEvent", {
        type: "char",
        ...event,
        text: "\r",
      })
    await tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...event })
  }
  const type = (text: string) => tab.send("Input.insertText", { text })
  /** Opens Find with its shortcut and searches for `text`. */
  const search = async (text: string) => {
    await press("k", 75, MOD)
    await tab.until(
      `${FIELD} && document.activeElement === ${FIELD}`,
      "the shortcut opens Find with focus in its field"
    )
    await type(text)
    await tab.until(
      `${FIELD}.value === ${JSON.stringify(text)}`,
      "the field takes the text"
    )
  }
  /** As `search`, until the row holding `row` is the one Enter opens. */
  const find = async (text: string, row: string) => {
    await search(text)
    await tab.until(highlighted(row), `${row} is highlighted`)
  }
  /** Presses the highlighted result with the pointer. */
  const click = async (modifiers = 0) => {
    const POINT = `(({ x, y }) => ({ x: x + 20, y: y + 10 }))(${ACTIVE}.getBoundingClientRect())`
    // A page still arriving takes no press.
    await tab.until(
      `(({ x, y }) => document.elementFromPoint(x, y)?.closest("[role=option]"))(${POINT})`,
      "the pointer reaches the result"
    )
    await pressAt(tab, ACTIVE, 20, 10, { modifiers })
  }
  return { tab, press, type, search, find, click }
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
      desk!.url,
      `${desk!.url}?filter=all`,
      ...links.map((href) => new URL(href, desk!.url).href),
    ]
    const visited = [`${desk!.url}?filter=all`]
    for (let step = 0; visited.length < 15; step += 1) {
      const url = pages[step % pages.length]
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
        repository!.directory,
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

  test("Find opens a unit by its file, then lands on a file of the unit on the desk", async () => {
    await fresh()
    const [expiry, list, zone] = [
      "src/share/expiry.ts",
      "src/share/list.ts",
      "src/time/zone.ts",
    ]
    await repository!.commit([expiry, list, zone], 120)
    await repository!.land([
      {
        title: "Links expire",
        lane: "human-required",
        paths: [expiry, list],
        lines: 120,
      },
      {
        title: "Dates take a time zone",
        lane: "agentic",
        paths: [zone],
        lines: 120,
      },
    ])
    landed += 1

    const { tab, press, type, search, find, click } = await openToFind()
    await find("src/", "Links expire")
    // As Chrome gives them to assistive technology.
    const { nodes } = (await tab.send("Accessibility.getFullAXTree")) as {
      nodes: Array<{
        role?: { value: string }
        name?: { value: string }
        properties?: Array<{ name: string; value: { value?: unknown } }>
      }>
    }
    const read = (role: string) => {
      const node = nodes.find((each) => each.role?.value === role)
      const state = (name: string) =>
        node?.properties?.find((each) => each.name === name)?.value.value
      return [node?.name?.value, state("expanded"), state("autocomplete")]
    }
    expect(read("combobox")).toEqual(["Find", true, "list"])
    expect(read("listbox")[0]).toBe("Results")
    const CLOSE = `document.activeElement.getAttribute("aria-label") === "Close Find"`
    await press("Tab", 9)
    await tab.until(CLOSE, "Tab leaves the field for the close button")
    await press("Tab", 9)
    await tab.until(
      `document.activeElement === ${FIELD}`,
      "the next Tab returns to the field, past every result"
    )
    await press("ArrowDown", 40)
    await tab.until(
      highlighted("Dates take a time zone"),
      "an arrow moves the highlight, and what is announced"
    )
    await press("Enter", 13)
    await tab.until(deskOf("Dates take a time zone"), "the unit's desk opens")
    await find("links expire", "Links expire")
    await press("Enter", 13)
    await tab.until(deskOf("Links expire"), "another unit opens from the desk")

    const address = await tab.evaluate<string>("location.href")
    const top = (path: string) => below(fileCard(path))
    const shows = (path: string) =>
      `!${FIELD} && ${top(path)} > -2 && ${top(path)} < innerHeight / 2`
    const hasKeys = (path: string) =>
      `document.activeElement === ${fileCard(path)}.querySelector("[data-file-header] button")`
    await tab.until(
      `${fileCard(list)} && ${top(list)} > innerHeight`,
      "the second file starts below the view"
    )
    await find("list.ts", "list.ts")
    await press("Enter", 13)
    await tab.until(shows(list), "the chosen file scrolls into view")

    /** The line whose number has focus, inside the diff's shadow root. */
    const LINE = `document.activeElement.shadowRoot?.activeElement?.getAttribute("data-column-number")`
    const toThirdLine = async (path = list) => {
      await tab.evaluate(
        `${fileCard(path)}.querySelector("diffs-container").shadowRoot.querySelector('[data-column-number="1"]').focus()`
      )
      await press("ArrowDown", 40)
      await press("ArrowDown", 40)
      await tab.until(`${LINE} === "3"`, "the arrows move to the third line")
    }
    await toThirdLine()
    await search("list.ts")
    await press("Escape", 27)
    await tab.until(
      `!${FIELD} && ${LINE} === "3"`,
      "Escape gives focus back to the same line"
    )
    await search("list.ts")
    // Sent together, as presses queue while a page is busy.
    await Promise.all([press("Escape", 27), press("k", 75, MOD)])
    await tab.until(
      `${FIELD}?.value === "" && document.activeElement === ${FIELD}`,
      "Find opened again as it closes has focus in its field"
    )
    await press("Escape", 27)
    await tab.until(
      `!${FIELD} && ${LINE} === "3"`,
      "Find closed and opened again still returns to that line"
    )

    await find("expiry.ts", "expiry.ts")
    await press("Enter", 13)
    await tab.until(shows(expiry), "a file chosen from the line shows")
    await press("ArrowDown", 40)
    expect(
      await tab.evaluate(`[${LINE} ?? null, ${hasKeys(expiry)}]`),
      "The line left behind takes no key; the file shown does"
    ).toEqual([null, true])

    // Files this short stay preloaded after End, though the focused line is gone.
    await toThirdLine(expiry)
    await press("End", 35)
    await tab.until(drawnLine(list, 120), "End draws the last line")
    await settled(tab, top(list))
    await press("Tab", 9)
    expect(
      await tab.evaluate(`${fileCard(list)}.contains(document.activeElement)`),
      "Tab after End stays in the last file"
    ).toBe(true)

    await toThirdLine()
    await press("Enter", 13)
    const NOTE = `document.querySelector('[role=dialog][aria-label^="New review comment"] textarea')`
    await tab.until(
      `${NOTE} && document.activeElement === ${NOTE}`,
      "Enter on a line opens a comment"
    )
    await type("Unfinished note.")
    await find("expiry.ts", "expiry.ts")
    await click()
    await tab.until(
      `${shows(expiry)} && ${hasKeys(expiry)} && !${NOTE}`,
      "a file clicked in Find sets the comment aside"
    )
    await type("q")
    const DRAFT = `document.querySelector("button[aria-label^='Draft comment on']")`
    await tab.until(DRAFT, "the comment waits as a draft on its line")
    await tab.evaluate(`${DRAFT}.click()`)
    await tab.until(
      `document.activeElement === ${NOTE} && ${NOTE}?.value === "Unfinished note."`,
      "the draft opens with its text as it was left"
    )
    await press("Escape", 27)
    await tab.until(`!${NOTE}`, "Escape sets it aside again")

    const SETTINGS = `document.querySelector("header a[aria-label=Settings]")`
    await tab.evaluate(`${SETTINGS}.focus()`)
    await find("time/zone", "Dates take a time zone")
    await press("Tab", 9)
    await tab.until(CLOSE, "Tab reaches the close button on the desk")
    await press("[", 219)
    await press("Escape", 27)
    await tab.until(
      `!${FIELD} && document.activeElement === ${SETTINGS}`,
      "Escape gives focus back"
    )
    expect(await tab.evaluate<string>("location.href")).toBe(address)
    const RAIL = `document.querySelector("[aria-label='Expand sidebar']")`
    expect(await tab.evaluate(`${RAIL} === null`)).toBe(true)
    await press("[", 219)
    await tab.until(RAIL, "the same key on the desk collapses the sidebar")
  }, 120_000)

  test("Find lists each unit once, follows the page's data, and never decides", async () => {
    await fresh()
    const paths = ["src/keys/issue.ts", "src/keys/revoke.ts"]
    await repository!.commit(paths, 20)
    const units = [
      { title: "Keys rotate", lane: "human-required", paths, lines: 20 },
    ]
    await repository!.land(units)
    const cycle = await repository!.land(units)
    landed += 2
    const { tab, press, type, search, find, click } = await openToFind()

    // One review's page, and a batch that isn't here.
    for (const path of [
      `/cycles/${cycle}`,
      "/batch/01MAFWDPEQM0AJE2W71Q3Q1NEZ",
    ]) {
      const HERE = `location.pathname.endsWith("${path}")`
      await tab.evaluate(
        `void window.__TSR_ROUTER__.navigate({ to: "${path}" })`
      )
      await tab.until(`${SETTLED} && ${HERE}`, `${path} opens`)
      await search("reviews")
      expect(await tab.evaluate<string[]>(ROWS), path).toEqual(["Reviews"])
      await press("Enter", 13)
      await tab.until(
        `${SETTLED} && !${FIELD} && !${HERE} && ${radio("All")}`,
        `${path} leads to every review`
      )
    }
    await tab.evaluate(`${radio("All")}.click()`)
    await tab.until(
      `${SETTLED} && location.search === "?filter=all"`,
      "every review is listed"
    )

    await search("Review")
    const listed = await tab.evaluate<string[]>(ROWS)
    expect(listed).not.toContain("Reviews")
    const first = await tab.evaluate<string>(`${ACTIVE}.pathname`)
    await repository!.land(units)
    landed += 1
    await tab.until(
      `${ROWS}.length === ${listed.length + 1} && ${FIELD}.value === "Review"`,
      "a review landing while Find is open joins its results"
    )
    const links = await tab.evaluate<string[]>(
      `[...document.querySelectorAll("[role=option]")].map((row) => row.pathname)`
    )
    expect(links.indexOf(first)).toBe(1)
    expect(await tab.evaluate<string>(`${ACTIVE}.pathname`)).toBe(first)
    // Sent together, as presses queue while a page is busy.
    await Promise.all([
      press("ArrowDown", 40),
      press("ArrowDown", 40),
      press("ArrowUp", 38),
    ])
    const address = links[2]
    await tab.until(
      `${ACTIVE}.pathname === ${JSON.stringify(address)}`,
      "quick arrows each move one review"
    )
    await repository!.land(units)
    landed += 1
    await tab.until(
      `${ROWS}.length === ${listed.length + 2}`,
      "another review joins above the one moved to"
    )
    await press("Enter", 13)
    await tab.until(BATCH, "Enter opens a review")
    expect(await tab.evaluate<string>("location.pathname")).toBe(address)

    await search("src/keys")
    expect(await tab.evaluate<string[]>(ROWS)).toEqual(["Keys rotate"])
    await type("/absent")
    await tab.until(
      `document.querySelector("[role=dialog]").textContent.includes("No matches for “src/keys/absent”")`,
      "a search nothing matches says so"
    )
    const batch = await tab.evaluate<string>("location.href")
    await press("Enter", 13)
    await tab.until(FIELD, "Enter leaves Find open")
    expect(await tab.evaluate<string>("location.href")).toBe(batch)
    await press("Escape", 27)
    const ON_BUTTON = `!${FIELD} && document.activeElement === document.querySelector("button[data-find]")`
    await tab.until(ON_BUTTON, "Escape closes Find")

    await search("settings")
    await tab.evaluate(
      `addEventListener("click", (event) => { window.__toBrowser = !event.defaultPrevented }, { once: true })`
    )
    await click(MOD)
    await tab.until(
      `${ON_BUTTON} && window.__toBrowser`,
      "a click for a new tab is left to the browser, and closes Find where it was"
    )
    expect(await tab.evaluate<string>("location.href")).toBe(batch)

    await search("settings")
    await tab.evaluate(`document.querySelector("[role=option]").click()`)
    await tab.until(
      `${SETTLED} && !${FIELD} && location.pathname.endsWith("/settings")`,
      "a click opens Settings"
    )
    await search("")
    expect(await tab.evaluate<string[]>(ROWS)).toEqual(["Reviews"])
    await press("Escape", 27)
    await tab.until(`!${FIELD}`, "Escape closes Find")
    await tab.go(-1)
    await tab.until(BATCH, "Back returns to the batch")

    await find("rotate", "Keys rotate")
    await press("Enter", 13)
    await tab.until(deskOf("Keys rotate"), "the unit's desk opens")
    await tab.evaluate(
      `[...document.querySelectorAll("[data-decision-dock] button")].find((b) => b.textContent.startsWith("Request changes")).click()`
    )
    const TEXT = `document.querySelector("[data-decision-dock] textarea")`
    // Focus comes while React still sets the request up, and text typed then is lost. The effects that keep it also start its rise.
    await tab.until(
      `document.activeElement === ${TEXT} && getComputedStyle(${TEXT}.closest("[role=dialog]")).opacity === "1"`,
      "the request for changes has risen, with focus in its text"
    )
    await type("Half a thought")
    expect(await tab.evaluate<string>(`${TEXT}.value`)).toBe("Half a thought")
    await tab.evaluate(`(() => {
      window.__sent = []
      const native = window.fetch
      window.fetch = (input, init) => {
        const { method, url } = new Request(input, init)
        if (method !== "GET") window.__sent.push(method + " " + url)
        return native(input, init)
      }
    })()`)
    await find("rotate", "Keys rotate")
    const here = await tab.evaluate<string>("location.href")
    // The desk takes Enter with either ⌘ or Ctrl as its decision.
    for (const [name, modifier] of [
      ["⌘", 4],
      ["Ctrl", 2],
    ] as const) {
      await press("Enter", 13, modifier)
      expect(
        await tab.evaluate<unknown>(
          `[document.activeElement === ${FIELD}, ${FIELD}?.value, location.href, window.__sent]`
        ),
        `${name} and Enter leave Find as it was`
      ).toEqual([true, "rotate", here, []])
    }
    await press("Escape", 27)
    await tab.until(
      `!${FIELD} && document.activeElement === ${TEXT} && ${TEXT}.value === "Half a thought"`,
      "the request is still being written"
    )
    expect(await tab.evaluate<string[]>("window.__sent")).toEqual([])
    // The same keys in the request itself send it.
    await press("Enter", 13, MOD)
    await tab.until("window.__sent.length > 0", "the request is sent")
  }, 120_000)

  test("End and Home reach the exact end and top of a change with long wrapped files", async () => {
    await fresh()
    const paths = ["src/wrap/first.ts", "src/wrap/last.ts"]
    const comment = ` // ${"a line longer than the desk is wide ".repeat(8)}`
    await repository!.commit(paths, 1200, comment)
    await repository!.land([
      { title: "Lines wrap", lane: "human-required", paths, lines: 9000 },
    ])
    landed += 1
    const { tab, press, find } = await openToFind()
    await find("Lines wrap", "Lines wrap")
    await press("Enter", 13)
    await tab.until(deskOf("Lines wrap"), "the unit's desk opens")
    await tab.until(drawnLine(paths[0], 1), "the first file is drawn")
    await tab.until(UNCOVERED, "the page's transition is over")
    const TITLE = `${DESK}.querySelector("h1")`
    const TOP = `${DESK}.scrollTop`
    /** Pixels left to the end. */
    const LEFT = `(${DESK}.scrollHeight - ${DESK}.clientHeight - ${TOP})`
    const GUTTER = `${fileCard(paths[0])}.querySelector("diffs-container").shadowRoot.querySelector('[data-column-number="1"]')`
    for (const [round, pressed] of [
      ["first", drawnLine(paths[0], 1)],
      ["second", TITLE],
      ["selected", GUTTER],
      // TEMPORARY: more samples of the intermittent failure.
      ...Array.from({ length: 3 }, () => ["selected", GUTTER]),
    ]) {
      if (round === "selected") {
        // TEMPORARY: a repeat starts with the line selected, and Space would only clear it.
        if (
          await tab.evaluate<boolean>(
            `${pressed}.hasAttribute("data-selected-line")`
          )
        ) {
          await tab.evaluate(`${pressed}.focus()`)
          await press(" ", 32)
          await tab.until(
            `${pressed}?.hasAttribute("data-selected-line") === false`,
            "Space clears the first line's selection"
          )
        }
        // End takes the focused line offscreen, into another file, and Home must still go back.
        await tab.evaluate(`${pressed}.focus()`)
        await press(" ", 32)
        await tab.until(
          `${pressed}?.hasAttribute("data-selected-line")`,
          "Space draws the first line selected"
        )
      } else await pressAt(tab, pressed, 40, 5)
      if (round === "selected") await tab.evaluate(TRACE)
      await press("End", 35)
      await tab.until(
        drawnLine(paths[1], 1200),
        `the ${round} End draws the last line`
      )
      const left = await settled(tab, `(window.__note?.("frame"), ${LEFT})`)
      if (round === "selected") {
        const trace = await tab.evaluate<string[]>("window.__stopTrace()")
        console.warn(
          [
            `[browser] selected End, left ${left}`,
            "ms kind asked from scrollTop scrollHeight clientHeight held focus",
            ...trace,
          ].join("\n")
        )
      }
      expect(Math.abs(left), `${round} End`).toBeLessThan(1)
      if (round === "selected")
        expect(
          await tab.evaluate(
            `${fileCard(paths[1])}.contains(document.activeElement)`
          ),
          "End moves focus from the selected line to the last file"
        ).toBe(true)
      await press("Home", 36)
      await tab.until(
        drawnLine(paths[0], 1),
        `the ${round} Home draws the first line`
      )
      expect(await settled(tab, TOP), `${round} Home`).toBe(0)
    }

    await pressAt(tab, TITLE, 40, 5)
    await press("End", 35)
    await settled(tab, TOP)
    // Lines drawn above lengthen the page, so the way back is told by what is left below.
    await tab.evaluate(`(() => {
      window.backwards = 0
      let last = 0
      ${DESK}.addEventListener("scroll", () => {
        const left = ${LEFT}
        window.backwards = Math.max(window.backwards, last - left)
        last = left
      })
    })()`)
    for (let page = 0; page < 30; page++) {
      await press("PageUp", 33)
      await Bun.sleep(50)
    }
    expect(await settled(tab, LEFT), "Page Up leaves the end").toBeGreaterThan(
      5000
    )
    expect(
      await tab.evaluate("window.backwards"),
      "Page Up after End never goes back towards the end"
    ).toBeLessThan(2)

    // Once End has landed, a scroll the browser makes, such as for find or focus, isn't the key's.
    await press("End", 35)
    await settled(tab, TOP)
    await tab.evaluate(`${TITLE}.scrollIntoView()`)
    expect(
      await settled(tab, LEFT),
      "The title scrolled into view right after End stays in view"
    ).toBeGreaterThan(5000)

    // End pressed at the end scrolls nothing, so the next scroll isn't the key's either.
    await press("End", 35)
    await settled(tab, TOP)
    await press("End", 35)
    await tab.evaluate(`${DESK}.scrollBy(0, -200)`)
    expect(
      await settled(tab, LEFT),
      "A later scroll isn't taken for End's own"
    ).toBeGreaterThan(100)

    await press("End", 35)
    await settled(tab, TOP)
    await tab.evaluate(
      `[...document.querySelectorAll("[role=radio]")].find((r) => r.textContent.startsWith("Files")).click()`
    )
    const listed = (name: string) =>
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("${name}") && !${DESK}.contains(b))`
    await tab.until(listed("first.ts"), "the sidebar lists the files")
    await pressAt(tab, listed("first.ts"), 40, 5)
    await press("End", 35)
    expect(
      Math.abs(await settled(tab, below(fileCard(paths[0])))),
      "A far file chosen after End is shown, and End in the sidebar leaves it"
    ).toBeLessThan(20)

    await pressAt(tab, listed("last.ts"), 40, 5)
    expect(
      Math.abs(await settled(tab, below(fileCard(paths[1])))),
      "The last file"
    ).toBeLessThan(20)
    await tab.evaluate(`${DESK}.scrollBy(0, -200)`)
    await settled(tab, TOP)
    await pressAt(tab, fileCard(paths[1]), 40, -4)
    await press("Tab", 9)
    expect(
      await tab.evaluate(
        `${fileCard(paths[0])}.contains(document.activeElement)`
      ),
      "Tab after a press between files goes to the files, not the top of the desk"
    ).toBe(true)

    // The pressed file is far away after End, so Tab from it would leave the end.
    await press("Home", 36)
    await tab.until(
      `${TOP} === 0 && ${drawnLine(paths[0], 1)}`,
      "Home draws the first line again"
    )
    await settled(tab, TOP)
    await pressAt(tab, drawnLine(paths[0], 1), 40, 5)
    await press("End", 35)
    await tab.until(
      drawnLine(paths[1], 1200),
      "End after a press in the first file draws the last line"
    )
    await settled(tab, LEFT)
    await press("Tab", 9)
    expect(
      await tab.evaluate(
        `${fileCard(paths[1])}.contains(document.activeElement)`
      ),
      "Tab after End goes to the file being read, not the one pressed before"
    ).toBe(true)
  }, 120_000)

  // Why: a far line's place is an estimate until the files above it are drawn, so a landing that
  // isn't held misses it; and an End pressed with Shift selects, so holding the end loses the selection.
  test("a briefing's phrase lands on its far line, and Shift+End there keeps the selection", async () => {
    await fresh()
    const paths = Array.from({ length: 8 }, (_, n) => `src/wrap/${n + 1}.ts`)
    const comment = ` // ${"a line longer than the desk is wide ".repeat(8)}`
    // The second file is an edited one, whose unchanged lines are folded.
    await repository!.commit([paths[1]], 200, comment)
    await repository!.commit(paths, 400, comment)
    await repository!.land([
      {
        title: "A far line",
        lane: "human-required",
        paths,
        lines: 9000,
        phrase: { text: "The far value changes", path: paths[4], line: 390 },
      },
    ])
    landed += 1
    const { tab, press, find } = await openToFind()
    await find("A far line", "A far line")
    await press("Enter", 13)
    await tab.until(deskOf("A far line"), "the unit's desk opens")
    const FAR = drawnLine(paths[4], 390)
    const PHRASE = `document.querySelector("[data-phrase-link]")`
    await tab.until(drawnLine(paths[0], 1), "the file is drawn")
    await tab.until(UNCOVERED, "the page's transition is over")
    await pressAt(tab, PHRASE, 30, 8)
    await tab.until(`${DESK}.scrollTop > 1500`, "the phrase moves the desk")
    const top = await settled(tab, below(FAR))
    expect(top, "The far line is under the file's header").toBeWithin(0, 100)
    // Content that changes size can move the desk with it, as the browser's scroll anchoring does.
    await tab.evaluate(
      `(${DESK}.firstElementChild.style.paddingBottom = "72px", ${DESK}.scrollBy(0, -200))`
    )
    expect(
      await settled(tab, below(FAR)),
      "A move that comes with a change in the content is undone"
    ).toBe(top)

    // The browser's find and focus scroll like this, with no input and nothing changed.
    const { result } = (await tab.send("Runtime.evaluate", {
      expression: `${DESK}.querySelector("h1")`,
    })) as { result: { objectId: string } }
    await tab.send("DOM.scrollIntoViewIfNeeded", { objectId: result.objectId })
    expect(
      await settled(tab, `${DESK}.scrollTop`),
      "A scroll of the browser's own stays where it went"
    ).toBeLessThan(1500)

    // Too narrow for Split, the desk redraws the file as Stacked under the held line.
    const HOST = `${fileCard(paths[4])}?.querySelector("diffs-container")`
    const TINT = `${HOST}?.shadowRoot?.querySelector("[data-overlay-land]")`
    const resize = (width: number) =>
      tab.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 0,
        mobile: false,
      })
    const choose = (name: string) =>
      tab.evaluate(
        `[...document.querySelectorAll("[role=radio]")].find((radio) => (radio.ariaLabel ?? radio.textContent).trim() === "${name}").click()`
      )
    const drawnAs = (layout: string) =>
      tab.until(
        `${HOST}?.dataset.layout === "${layout}" && ${FAR}`,
        `the far line is drawn in the ${layout} layout`
      )
    await resize(1440)
    await settled(tab, `${DESK}.clientWidth`)
    await choose("Split")
    await tab.until(
      `${HOST}?.dataset.layout === "split"`,
      "the file takes the split layout"
    )
    await settled(tab, `${DESK}.scrollTop`)
    // While the tint shows, the landing is over: a redraw must not undo a later Home.
    await pressAt(tab, PHRASE, 30, 8)
    await tab.until(TINT, "the landing tints the far line before Home")
    await press("Home", 36)
    await tab.until(`${DESK}.scrollTop === 0`, "Home leaves the far line")
    await resize(1160)
    await tab.until(
      `document.querySelector("[data-split-fallback]")`,
      "Split falls back to Stacked after Home"
    )
    expect(
      await settled(tab, `${DESK}.scrollTop`),
      "Home stays at the top when Split falls back during the tint"
    ).toBe(0)
    await resize(1440)
    await tab.until(
      `${HOST}?.dataset.layout === "split"`,
      "the file returns to the split layout"
    )
    await settled(tab, `${DESK}.scrollTop`)
    await pressAt(tab, PHRASE, 30, 8)
    await tab.until(TINT, "the landing tints the far line")
    await tab.until(`!${TINT}`, "the landing's tint clears")
    await drawnAs("split")
    const held = await settled(tab, below(FAR))
    expect(held, "The phrase lands in Split").toBeWithin(0, 100)
    await resize(1160)
    await tab.until(
      `document.querySelector("[data-split-fallback]")`,
      "Split falls back to Stacked"
    )
    await drawnAs("stacked")
    expect(
      await settled(tab, below(FAR)),
      "The far line stays put when Split falls back"
    ).toBeCloseTo(held, 0)
    await resize(1440)
    await drawnAs("split")
    expect(
      await settled(tab, below(FAR)),
      "The far line stays put when Split returns"
    ).toBeCloseTo(held, 0)
    // Choosing a layout is input, which lets go of the far line.
    await choose("Stacked")
    await tab.until(
      `${HOST}?.dataset.layout === "stacked"`,
      "the file takes the stacked layout"
    )
    await tab.send("Emulation.clearDeviceMetricsOverride")
    await settled(tab, `${DESK}.scrollTop`)
    await tab.send("DOM.scrollIntoViewIfNeeded", { objectId: result.objectId })
    expect(
      await settled(tab, `${DESK}.scrollTop`),
      "The desk is back near its top"
    ).toBeLessThan(1500)

    await pressAt(tab, PHRASE, 30, 8)
    await tab.until(`${DESK}.scrollTop > 1500`, "the phrase moves the desk")
    expect(await settled(tab, below(FAR)), "The phrase lands again").toBe(top)

    const SELECTED = `document.querySelector("diffs-container").shadowRoot.getSelection().toString().length`
    await pressAt(tab, FAR, 30, 8)
    await pressAt(tab, FAR, 30, 8, { clickCount: 2 })
    const word = await tab.evaluate<number>(SELECTED)
    expect(word, "A double press selects a word").toBeGreaterThan(0)
    // The command is what a Mac's own key binding for Shift+End sends with the key.
    await tab.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "End",
      windowsVirtualKeyCode: 35,
      modifiers: 8,
      commands: ["moveToEndOfDocumentAndModifySelection"],
    })
    expect(
      await settled(tab, SELECTED),
      "Shift+End extends the selection"
    ).toBeGreaterThan(word)
  }, 120_000)
})

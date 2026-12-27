import { mkdtempSync, rmSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join, normalize } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, test } from "bun:test"

import { findChrome, launchChrome } from "./chrome"
import type { Tab } from "./chrome"

/**
 * Runs the UI package's Storybook stories that have a play function, each in a
 * document of its own in a real Chrome, and registers one test per story that
 * fails with the story's own error. Storybook is built once per process in
 * development mode, so React's act wraps rendering and events as it does in
 * Storybook's own window. Each story gets the viewport its globals name, and
 * fresh storage. Set `STORIES` to a comma-separated list of story ids to run
 * only those.
 */

const UI = fileURLToPath(new URL("../../../packages/ui", import.meta.url))
/** How long one story may take, from its navigation to Storybook's verdict. */
const STORY_LIMIT_MS = 60_000
/** The window when a story names no viewport: chrome.ts's own size. */
const DEFAULT_SIZE = { width: 1280, height: 800 }
/**
 * Off: the accessibility scan never fails a story here, and it runs after the
 * play function has given its verdict.
 */
const GLOBALS = "a11y.manual:!true"

type Size = { width: number; height: number }
type Playable = { id: string; size: Size }
/** A story to play at its size, or one that cannot be played, with why. */
type Story =
  (Playable & { refused?: undefined }) | { id: string; refused: string }
type Verdict = { id: string; status: string; errors: string[] }

/** Runs before each document's own scripts: keeps the verdict of the story it loads. */
export const WATCH = `(() => {
  const errors = []
  const text = (e) => e?.stack || [e?.name, e?.message ?? e?.description ?? String(e)].filter(Boolean).join(": ")
  const id = new URLSearchParams(location.search).get("id")
  const end = (status) => { window.__verdict ??= { id, status, errors } }
  let held
  Object.defineProperty(window, "__STORYBOOK_ADDONS_CHANNEL__", {
    configurable: true,
    get: () => held,
    set: (channel) => {
      held = channel
      for (const name of ["playFunctionThrewException", "storyThrewException", "unhandledErrorsWhilePlaying"])
        channel.on(name, (e) => { for (const one of [e].flat()) errors.push(text(one)) })
      for (const name of ["storyErrored", "storyMissing"])
        channel.on(name, (e) => { errors.push(name + ": " + text(e)); end("error") })
      // Storybook's own window reports a play that threw as finished with success.
      channel.on("storyFinished", (e) => { if (e.storyId === id) end(errors.length > 0 ? "error" : e.status) })
    },
  })
})()`

/** Builds Storybook into `out`. */
const build = async (out: string) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--bun",
      "x",
      "storybook",
      "build",
      "--output-dir",
      out,
      "--quiet",
    ],
    { cwd: UI, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0)
    throw new Error(`Storybook's build exited ${code}:\n${stdout}${stderr}`)
}

const serve = (dir: string) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const file = Bun.file(
        join(dir, normalize(decodeURIComponent(new URL(request.url).pathname)))
      )
      return (await file.exists())
        ? new Response(file)
        : new Response("Not found", { status: 404 })
    },
  })

type Viewport = { value?: string; isRotated?: boolean } | string | undefined
type Options = Partial<
  Record<string, { styles?: { width?: string; height?: string } }>
>

/**
 * The size Storybook's toolbar would give the story's frame. A name its options
 * do not define fails here: Storybook would show the first option instead.
 */
const sizeOf = (
  id: string,
  viewport: Viewport,
  options: Options | undefined,
  builtIn: Options
): Size => {
  const value = typeof viewport === "string" ? viewport : viewport?.value
  if (value === undefined || value === "reset") return DEFAULT_SIZE
  const styles = (options ?? builtIn)[value]?.styles
  if (styles === undefined)
    throw new Error(`${id}: viewport "${value}" is not defined for this story`)
  const px = (length: string | undefined) => {
    const found = /^(\d+)px$/.exec(length ?? "")
    if (!found)
      throw new Error(
        `${id}: viewport "${value}" is not sized in px: ${length}`
      )
    return Number(found[1])
  }
  const [width, height] = [px(styles.width), px(styles.height)]
  return typeof viewport === "object" && viewport.isRotated
    ? { width: height, height: width }
    : { width, height }
}

/** Loads every story in one page and reads the globals and viewport options of those with a play function. */
const readStories = async (tab: Tab, origin: string): Promise<Story[]> => {
  await tab.navigate(`${origin}/iframe.html`)
  await tab.until(
    "window.__STORYBOOK_PREVIEW__?.storyStoreValue",
    "Storybook's preview starts"
  )
  const only = process.env.STORIES?.split(",").map((id) => id.trim())
  const loaded = await tab.evaluate<
    Array<{ id: string; viewport: Viewport; options: Options | undefined }>
  >(`(async () => {
    const preview = window.__STORYBOOK_PREVIEW__
    const { entries } = await (await fetch("index.json")).json()
    const only = ${JSON.stringify(only ?? null)}
    const ids = Object.values(entries)
      .filter((e) => e.type === "story")
      .map((e) => e.id)
      .filter((id) => !only || only.includes(id))
    const out = []
    // The loaded story, not the index's play-fn tag: a story that spreads
    // another's play has no tag.
    for (const id of ids) {
      const story = await preview.storyStoreValue.loadStory({ storyId: id })
      if (story.playFunction)
        out.push({ id, viewport: story.storyGlobals?.viewport, options: story.parameters?.viewport?.options })
    }
    return out
  })()`)
  if (only)
    for (const id of only)
      if (!loaded.some((story) => story.id === id))
        throw new Error(`${id}: no such story with a play function`)
  const { MINIMAL_VIEWPORTS } = (await import(
    Bun.resolveSync("storybook/viewport", UI)
  )) as { MINIMAL_VIEWPORTS: Options }
  const stories = loaded.map(({ id, viewport, options }): Story => {
    try {
      return { id, size: sizeOf(id, viewport, options, MINIMAL_VIEWPORTS) }
    } catch (error) {
      return { id, refused: (error as Error).message }
    }
  })
  if (stories.length === 0)
    throw new Error("No stories with a play function found")
  return stories
}

/** Plays one story in `tab`, in a fresh document with fresh storage, and returns its verdict. */
const play = async (
  tab: Tab,
  origin: string,
  story: Playable
): Promise<Verdict> => {
  await tab.navigate("about:blank")
  await tab.until(`location.href === "about:blank"`, "the last story unloads")
  await tab.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
  await tab.send("Emulation.setDeviceMetricsOverride", {
    ...story.size,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await tab.navigate(
    `${origin}/iframe.html?id=${story.id}&viewMode=story&globals=${GLOBALS}`
  )
  await tab.until(
    `window.__verdict?.id === ${JSON.stringify(story.id)}`,
    `${story.id} finishes`,
    STORY_LIMIT_MS
  )
  return tab.evaluate<Verdict>("window.__verdict")
}

/**
 * A tab of its own Chrome, focused as a person's page is, marked as
 * Storybook's runners mark theirs. Its scrollbars take no room, as a Mac's
 * and a phone's do, so a story's frame is as wide as its viewport on every
 * platform. `owner` closes the Chrome, whether or not the tab opened.
 */
const openTab = async (executable: string, owner: AsyncDisposableStack) => {
  const browser = await launchChrome(executable)
  owner.defer(() => browser.close())
  const tab = await browser.open("about:blank", WATCH)
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true })
  await tab.send("Emulation.setScrollbarsHidden", { hidden: true })
  const { userAgent } = (await tab.send("Browser.getVersion")) as {
    userAgent: string
  }
  await tab.send("Emulation.setUserAgentOverride", {
    userAgent: `${userAgent} StorybookTestRunner`,
  })
  return tab
}

type Run = {
  stories: Story[]
  verdicts: Map<string, Promise<Verdict>>
  stop: () => Promise<void>
}

/**
 * Builds and serves Storybook, then plays `part` of `of` of its stories on one
 * browser per two cores. A failure on the way releases what it had opened
 * and rejects with its own error.
 */
export const start = async (
  executable: string,
  part: number,
  of: number
): Promise<Run> => {
  // Released in reverse order: the browsers, the server, then the folder.
  await using owned = new AsyncDisposableStack()
  const dir = mkdtempSync(join(tmpdir(), "neuve-storybook-"))
  owned.defer(() => rmSync(dir, { recursive: true, force: true }))
  await build(dir)
  const server = owned.adopt(serve(dir), (ownedServer) =>
    ownedServer.stop(true)
  )
  const origin = `http://127.0.0.1:${server.port}`
  const workers = Math.max(1, Math.floor(availableParallelism() / 2))
  // Every launch settles before a failure is thrown, so each Chrome opened is owned.
  const launches = await Promise.allSettled(
    Array.from({ length: workers }, () => openTab(executable, owned))
  )
  const tabs = launches.map((launch) => {
    if (launch.status === "rejected") throw launch.reason
    return launch.value
  })
  const stories = (await readStories(tabs[0], origin)).filter(
    (_, index) => index % of === part - 1
  )
  const verdicts = new Map(
    stories.map((story) => [story.id, Promise.withResolvers<Verdict>()])
  )
  const queue = stories.flatMap((story): Playable[] =>
    story.refused === undefined ? [story] : []
  )
  for (const story of stories)
    if (story.refused !== undefined)
      verdicts
        .get(story.id)!
        .resolve({ id: story.id, status: "refused", errors: [story.refused] })
  // Each browser takes the next story as it finishes one, in index order.
  for (const tab of tabs)
    void (async () => {
      for (let story = queue.shift(); story; story = queue.shift()) {
        const { id } = story
        verdicts.get(id)!.resolve(
          await play(tab, origin, story).catch((error: Error): Verdict => ({
            id,
            status: "timeout",
            errors: [error.message],
          }))
        )
      }
    })()
  const release = owned.move()
  return {
    stories,
    verdicts: new Map([...verdicts].map(([id, { promise }]) => [id, promise])),
    stop: () => release.disposeAsync(),
  }
}

/**
 * Registers one test for each story in part `part` of `of`, dealt in index
 * order, so that CI's shards split the stories between runners.
 */
export const testStories = async (part: number, of: number) => {
  const executable = findChrome()
  if (executable === undefined) {
    const message =
      "No Chrome found: install Google Chrome or set CHROME_BIN to run the stories"
    if (process.env.CI || process.env.NEUVE_MODE === "check")
      throw new Error(message)
    console.warn(`[stories] ${message}; skipping them`)
    return
  }
  const run = await start(executable, part, of)
  afterAll(run.stop)
  for (const story of run.stories)
    test(
      story.id,
      async () => {
        const verdict = await run.verdicts.get(story.id)!
        if (verdict.status !== "success")
          throw new Error(
            `${story.id} [${verdict.status}]\n${verdict.errors.join("\n") || "Storybook reported no error text"}`
          )
      },
      // The browsers play ahead: a story may also wait on those before it.
      STORY_LIMIT_MS * 3
    )
}

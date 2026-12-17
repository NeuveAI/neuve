import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A real Chrome for the browser tests, driven over the DevTools protocol with
 * Bun's own WebSocket. Tabs share one window, as a person's tabs do, so only
 * the tab in front is visible.
 */

const CANDIDATES: Record<string, string[]> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ],
}

/** The Chrome to drive: `CHROME_BIN` when set, else a usual install; undefined when there is none. */
export const findChrome = (): string | undefined => {
  const named = process.env.CHROME_BIN?.trim()
  if (named) return named
  return (CANDIDATES[process.platform] ?? []).find((path) => existsSync(path))
}

type Message = {
  id?: number
  method?: string
  params?: Record<string, unknown>
  sessionId?: string
  result?: Record<string, unknown>
  error?: { message: string }
}

/** One tab: evaluates script in its page and waits on what the page shows. */
export interface Tab {
  readonly targetId: string
  /** The value of `expression` in the page, awaited when it is a promise. */
  readonly evaluate: <T = unknown>(expression: string) => Promise<T>
  /** Waits until `expression` is truthy in the page; fails naming `what` after `timeoutMs`. */
  readonly until: (
    expression: string,
    what: string,
    timeoutMs?: number
  ) => Promise<void>
  /** Brings the tab in front: it becomes visible and the one in front before is hidden. */
  readonly front: () => Promise<void>
  readonly navigate: (url: string) => Promise<void>
  /** Back or forward one entry of the tab's history. */
  readonly go: (delta: -1 | 1) => Promise<void>
  readonly send: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>
  /** Calls `listener` with each of the tab's protocol events named `method`. */
  readonly on: (
    method: string,
    listener: (params: Record<string, unknown>) => void
  ) => void
}

export interface Browser {
  /** Opens `url` in a new tab in front, with `script` run before each document's own. */
  readonly open: (url: string, script?: string) => Promise<Tab>
  readonly close: () => Promise<void>
}

/** How often `until` looks again. */
const LOOK_MS = 50
/** How long one look waits for the page to answer. */
const LOOK_ANSWER_MS = 2_000

/** Starts a headless Chrome; if it fails to start, what it had opened is released. */
export async function launchChrome(executable: string): Promise<Browser> {
  // Released in reverse order: the socket, the exit hook, Chrome, its profile.
  await using owned = new AsyncDisposableStack()
  const profile = mkdtempSync(join(tmpdir(), "neuve-chrome-"))
  owned.defer(() => rmSync(profile, { recursive: true, force: true }))
  const chrome = Bun.spawn(
    [
      executable,
      "--headless",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--window-size=1280,800",
      // Linux runners refuse Chrome's user-namespace sandbox; the page is this app on loopback.
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    // Chrome leads a process group of its own, which its helpers join.
    { stdout: "ignore", stderr: "pipe", detached: true }
  )
  // Every helper inherits Chrome's stderr, so the pipe ends only once each has exited.
  let ended = false
  const listening = Promise.withResolvers<string>()
  const drained = (async () => {
    const decoder = new TextDecoder()
    let text = ""
    let address: string | undefined
    try {
      for await (const chunk of chrome.stderr) {
        if (address !== undefined) continue
        text += decoder.decode(chunk)
        address = /DevTools listening on (ws:\/\/\S+)/.exec(text)?.[1]
        if (address !== undefined) listening.resolve(address)
      }
    } finally {
      ended = true
      listening.reject(new Error(`Chrome exited before it listened:\n${text}`))
    }
  })()
  // Signals the group only until all of Chrome's processes have ended, while the group id is still Chrome's.
  const stop = () => {
    if (ended) return
    try {
      process.kill(-chrome.pid, "SIGKILL")
    } catch (error) {
      // No member was signalled: the group is gone, or macOS holds only Chrome's unreaped exit.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ESRCH" && code !== "EPERM") throw error
    }
  }
  owned.defer(async () => {
    stop()
    await Promise.all([chrome.exited, drained])
  })
  process.once("exit", stop)
  owned.defer(() => {
    process.off("exit", stop)
  })
  const address = await listening.promise
  const socket = new WebSocket(address)
  owned.defer(() => socket.close())
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = reject
  })
  let next = 0
  const waiting = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void
      reject: (error: Error) => void
    }
  >()
  const listeners = new Map<
    string,
    Array<(params: Record<string, unknown>) => void>
  >()
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as Message
    if (message.id !== undefined) {
      const entry = waiting.get(message.id)
      waiting.delete(message.id)
      if (message.error) entry?.reject(new Error(message.error.message))
      else entry?.resolve(message.result ?? {})
      return
    }
    const key = `${message.sessionId ?? ""}:${message.method}`
    for (const listener of listeners.get(key) ?? [])
      listener(message.params ?? {})
  }
  const send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      next += 1
      waiting.set(next, { resolve, reject })
      socket.send(JSON.stringify({ id: next, method, params, sessionId }))
    })

  async function open(url: string, script?: string): Promise<Tab> {
    const { targetId } = (await send("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string }
    const { sessionId } = (await send("Target.attachToTarget", {
      targetId,
      flatten: true,
    })) as { sessionId: string }
    const call = (method: string, params?: Record<string, unknown>) =>
      send(method, params, sessionId)
    const on: Tab["on"] = (method, listener) => {
      const key = `${sessionId}:${method}`
      listeners.set(key, [...(listeners.get(key) ?? []), listener])
    }
    await call("Page.enable")
    if (script !== undefined)
      await call("Page.addScriptToEvaluateOnNewDocument", { source: script })
    const evaluate = async <T>(expression: string): Promise<T> => {
      const { result, exceptionDetails } = (await call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })) as {
        result: { value: T }
        exceptionDetails?: { text: string }
      }
      if (exceptionDetails) throw new Error(exceptionDetails.text)
      return result.value
    }
    const until: Tab["until"] = async (
      expression,
      what,
      timeoutMs = 20_000
    ) => {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        // A page between documents may not answer at all; that is a look that saw nothing.
        const look = Promise.race([
          evaluate<boolean>(`!!(${expression})`),
          Bun.sleep(LOOK_ANSWER_MS).then(() => false),
        ])
        if (await look.catch(() => false)) return
        if (Date.now() > deadline)
          throw new Error(`${what}: not within ${timeoutMs / 1000} s`)
        await Bun.sleep(LOOK_MS)
      }
    }
    const tab: Tab = {
      targetId,
      evaluate,
      until,
      front: async () => {
        await call("Page.bringToFront")
      },
      // Chrome answers a navigation only once the page responds, which is never while the host's
      // connections are all held: callers wait on the page with `until` instead.
      navigate: async (to) => {
        void call("Page.navigate", { url: to }).catch(() => undefined)
      },
      go: async (delta) => {
        const { currentIndex, entries } = (await call(
          "Page.getNavigationHistory"
        )) as { currentIndex: number; entries: Array<{ id: number }> }
        const entry = entries[currentIndex + delta]
        if (entry === undefined) throw new Error("No history entry there")
        void call("Page.navigateToHistoryEntry", { entryId: entry.id }).catch(
          () => undefined
        )
      },
      send: call,
      on,
    }
    await tab.navigate(url)
    return tab
  }

  const release = owned.move()
  return {
    open,
    async close() {
      await Promise.race([
        send("Browser.close").catch(() => undefined),
        Bun.sleep(LOOK_ANSWER_MS),
      ])
      await release.disposeAsync()
    },
  }
}

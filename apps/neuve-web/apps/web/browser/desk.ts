import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { LandedUnit } from "./land-review"

/**
 * The built desk for the browser tests: a production build of this app,
 * served by `serve.ts` as Ace and `neuve review desk` serve it, over a
 * scratch repository whose Records a separate process writes, as the CLI and
 * the worker do.
 */

const WEB = join(import.meta.dir, "..")
/** Where the build goes; ignored by Git. */
const BUILD = join(WEB, "dist")
/** Ace's base for a project, which the built server requires. */
const BASE = `/review/${"a".repeat(64)}/`

const run = async (command: string[], cwd: string) => {
  const child = Bun.spawn(command, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0)
    throw new Error(`${command.join(" ")} exited ${code}\n${out}\n${err}`)
  return out.trim()
}

/** Builds the app as a release builds it. */
export const buildDesk = () =>
  run([process.execPath, "--no-env-file", "--bun", "vite", "build"], WEB)

/** A scratch repository with one commit and no store yet. */
export async function scratchRepository() {
  const directory = mkdtempSync(join(tmpdir(), "neuve-desk-"))
  const git = (...args: string[]) =>
    run(
      [
        "git",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      directory
    )
  await git("init", "--quiet", "--initial-branch=main")
  await git("commit", "--quiet", "--allow-empty", "-m", "start")
  return {
    directory,
    /** Commits files of `lines` numbered lines each, every one ending in `comment`. */
    async commit(paths: Array<string>, lines: number, comment = "") {
      const text = Array.from(
        { length: lines },
        (_, index) =>
          `export const value${index + 1} = ${index + 1}${comment}\n`
      ).join("")
      for (const path of paths) await Bun.write(join(directory, path), text)
      await git("add", ...paths)
      await git("commit", "--quiet", "-m", "files")
    },
    /**
     * Appends one reviewed cycle from its own process and returns its ID: of
     * one unit with no diff, or of `units` over the last commit.
     */
    land: (units?: Array<LandedUnit>) =>
      run(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "land-review.ts"),
          ...(units ? [JSON.stringify(units)] : []),
          directory,
        ],
        WEB
      ),
    remove: () => rmSync(directory, { recursive: true, force: true }),
  }
}

export interface Desk {
  /** The desk's address, ending in its base. */
  readonly url: string
  readonly pid: number
  readonly stop: () => Promise<void>
}

/** Serves the build over `repository` until stopped. */
export async function serveDesk(repository: string): Promise<Desk> {
  const ready = Promise.withResolvers<string>()
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", join(WEB, "serve.ts"), BUILD],
    {
      cwd: WEB,
      env: {
        ...process.env,
        NEUVE_REVIEW_BASE: BASE,
        NEUVE_REPOSITORY: repository,
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      ipc: (message: { kind?: string; url?: string }) => {
        if (message.kind === "review-ready" && message.url)
          ready.resolve(message.url)
      },
    }
  )
  void child.exited.then((code) =>
    ready.reject(new Error(`The desk exited ${code} before it was ready`))
  )
  const kill = () => child.kill("SIGTERM")
  process.once("exit", kill)
  const url = await ready.promise
  return {
    url,
    pid: child.pid,
    async stop() {
      process.off("exit", kill)
      child.kill("SIGTERM")
      await child.exited
    },
  }
}

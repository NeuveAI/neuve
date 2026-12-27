import { SharedWork } from "@neuve/records-core/shared-work"
import type { SharedOutcome } from "@neuve/records-core/shared-work"

import { git as run, spawnGit } from "./git.server"

/*
 * What git says of the reviewed ranges, read at page load as the
 * user's last fetch left the repository:
 * - which reviewed commits descend from which, for a later review whose
 *   range holds an earlier one;
 * - each range's commits by patch-id (`git patch-id --stable`, the rebase
 *   equivalence `git cherry` uses), for a rebased review a later review
 *   carries;
 * - whether a range is done against the repository's default branch
 *   (`origin/HEAD`, else the review's recorded base ref when it names a
 *   branch): landed, when its head is in the default branch or the diff of
 *   its head, or of a branch tip that holds it, from where that tip forks
 *   off the default branch has the patch-id of a first-parent commit of the
 *   default branch after that fork (a squash merge); gone, when its head is
 *   on no branch or tag, so its commits were rewritten or deleted.
 *
 * One bounded parent graph answers ancestry, range membership and which
 * tips hold each head. One log reads the distinct uncached range commits,
 * and one first-parent log per default tip covers forks that descend from
 * the graph's bound. Git reads each remaining fork's range directly.
 *
 * Only branches, remote branches, tags and an isolated chat's head
 * (`refs/neuve/agents/<chat>`, where its commits arrive in place of a
 * branch; not its working tree's `-work` ref) count as refs: Neuve's other refs (`refs/neuve/reviews/<head>`)
 * and other tools' refs keep commits from pruning, not a range open.
 *
 * A git failure (a repository git refuses, a broken object database, a git
 * past its deadline) is never an answer. Unreadable ranges have no patch
 * list. A failed history or landing read leaves that question unanswered.
 *
 * Each read runs once per key through records-core's shared work:
 * concurrent loads join the run in flight, and an answer that commit
 * IDs alone decide is kept for the next load. Answers that hang on refs are
 * keyed by the refs they read: one listing of them per load.
 */

export type RangeEnd = "landed" | "gone"

const COUNTED_REFS = [
  "refs/heads",
  "refs/remotes",
  "refs/tags",
  "refs/neuve/agents",
]

/** The door's copy of a chat's uncommitted working tree: never what holds its commits. */
const WORKING_TREE = /^refs\/neuve\/agents\/.*-work$/

/** A full commit ID; anything else from the store is never handed to git. */
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Git exited with an error: it said nothing about the ranges. */
class GitSilent extends Error {
  override readonly name = "GitSilent"

  constructor(
    command: string,
    readonly code: number
  ) {
    super(`git ${command} exited ${code}`)
  }
}

/** Stdout of a git command that must succeed. */
const must = async (
  at: string,
  args: ReadonlyArray<string>,
  input?: string | ReadableStream<Uint8Array>
) => {
  const { code, out } = await run(at, args, input)
  if (code !== 0) throw new GitSilent(args[0], code)
  return out
}

/** Stdout of a git command whose exit 1 means "none" (a missing ref, no common ancestor); undefined then. */
const maybe = async (at: string, args: ReadonlyArray<string>) => {
  const { code, out } = await run(at, args)
  if (code === 1) return undefined
  if (code !== 0) throw new GitSilent(args[0], code)
  return out
}

const lines = (text: string | undefined) =>
  (text ?? "").split("\n").filter((line) => line !== "")

/** Each change's patch-id in `git <args>`'s output, with the commit it names (none for a plain diff). */
const patchIds = async (
  at: string,
  args: ReadonlyArray<string>,
  input?: string
) => {
  const diff = spawnGit(at, args, input)
  const ids = await must(at, ["patch-id", "--stable"], diff.stdout)
  const code = await diff.exited
  if (code !== 0) throw new GitSilent(args[0], code)
  return lines(ids).map((line) => {
    const [patch = "", commit = ""] = line.split(" ")
    return { patch, commit }
  })
}

const ok = <T>(value: T): SharedOutcome<T, never> => ({
  kind: "succeeded",
  value,
})

const shared = async <T>(
  work: SharedWork<T>,
  scope: string,
  key: string,
  compute: () => Promise<T>
): Promise<T> => {
  const result = await work.run({
    scope,
    key,
    run: async () => ok(await compute()),
  })
  if (result.outcome.kind !== "succeeded") throw result.outcome.error
  return result.outcome.value
}

/** Only successful reads enter the caller's bounded memo. */
const once = async <T>(
  work: SharedWork<T>,
  scope: string,
  key: string,
  memo: Map<string, T>,
  compute: () => Promise<T>
): Promise<T> => {
  if (memo.has(key)) return memo.get(key) as T
  const value = await shared(work, scope, key, compute)
  memo.set(key, value)
  return value
}

const presentWork = new SharedWork<string>()

/** Peel tags recursively in the same batch that checks the reviewed object IDs. */
async function present(at: string, oids: ReadonlyArray<string>, refs: string) {
  const asked = [...new Set(oids)].filter((oid) => OID.test(oid)).sort()
  const branches = new Map<string, string>()
  const tips = new Set<string>()
  const tags = new Set<string>()
  for (const ref of lines(refs)) {
    const [oid, type, name] = ref.split(" ")
    if (WORKING_TREE.test(name)) continue
    if (type === "commit") {
      tips.add(oid)
      if (!name.startsWith("refs/tags/")) branches.set(name, oid)
    }
    if (type === "tag") tags.add(`${oid}^{commit}`)
  }
  const input = [...asked, ...tags].join("\n")
  const held = new Set<string>()
  if (input) {
    const out = await shared(
      presentWork,
      "web.range.present",
      `${at}\0${input}`,
      () =>
        must(
          at,
          ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
          input + "\n"
        )
    )
    lines(out).forEach((line, index) => {
      const [oid, type] = line.split(" ")
      if (type === "commit") (index < asked.length ? held : tips).add(oid)
    })
  }
  return { held, branches, tips: [...tips].sort() }
}

type History = {
  bound: string | undefined
  held: Set<string>
  branches: ReadonlyMap<string, string>
  tips: string[]
  parents: Map<string, string[]>
  ancestors: (from: string) => Set<string>
  descends: (ancestor: string, descendant: string) => boolean
}

const ancestryWork = new SharedWork<History>()
let ancestryMemo = new Map<string, History>()

/** Read branch tips and their parent graph together, bounded by the reviewed commits' common ancestor. */
async function historyOf(
  at: string,
  oids: ReadonlyArray<string>
): Promise<History> {
  const refs = await countedRefs(at)
  const { held, branches, tips } = await present(at, oids, refs)
  const commits = [...held].sort()
  const key = `${at}\0${commits.join(",")}\0${refs}`
  if (!ancestryMemo.has(key)) ancestryMemo = new Map()
  return once(
    ancestryWork,
    "web.range.ancestry",
    key,
    ancestryMemo,
    async () => {
      const bound =
        commits.length > 1
          ? lines(
              await maybe(at, [
                "merge-base",
                "--octopus",
                "--end-of-options",
                ...commits,
              ])
            )[0]
          : undefined
      const parents = new Map<string, string[]>()
      if (commits.length) {
        const revisions = new Set([...commits, ...tips])
        if (bound) revisions.add(`^${bound}`)
        const out = await must(
          at,
          ["rev-list", "--parents", "--stdin"],
          [...revisions].join("\n") + "\n"
        )
        for (const line of lines(out)) {
          const [commit, ...rest] = line.split(" ")
          parents.set(commit, rest)
        }
      }
      const reach = new Map<string, Set<string>>()
      const ancestors = (from: string) => {
        const known = reach.get(from)
        if (known) return known
        const seen = new Set<string>()
        const stack = [from]
        while (stack.length > 0) {
          const next = stack.pop() as string
          if (seen.has(next)) continue
          seen.add(next)
          stack.push(...(parents.get(next) ?? []))
        }
        reach.set(from, seen)
        return seen
      }
      return {
        bound,
        held,
        branches,
        tips,
        parents,
        ancestors,
        descends: (ancestor, descendant) =>
          held.has(ancestor) &&
          held.has(descendant) &&
          ancestors(descendant).has(ancestor),
      }
    }
  )
}

/** The reads of one page use the same snapshot of the counted refs and reviewed commits. */
export function rangeReads() {
  let history: History | undefined
  return {
    async ancestryOf(at: string, oids: ReadonlyArray<string>) {
      history = await historyOf(at, oids)
      return history.descends
    },
    rangeEnds: (at: string, ranges: ReadonlyArray<ReviewedHead>) =>
      rangeEnds(at, ranges, history),
    rangePatchesOf: (at: string, ranges: ReadonlyArray<Range>) =>
      rangePatchesOf(at, ranges, history),
  }
}

type Range = { readonly baseOid: string; readonly headOid: string }

const rangePatchWork = new SharedWork<Map<string, string | undefined>>()
let rangePatchMemo = new Map<string, string | undefined>()

const logOptions = [
  "-p",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--format=commit %H",
]

/** Split a fatal log error to isolate unreadable objects. Never retry a timed-out process. */
async function readPatches(
  at: string,
  commits: string[]
): Promise<Map<string, string | undefined>> {
  const key = `${at}\0${commits.join(",")}`
  return shared(rangePatchWork, "web.range.patches", key, async () => {
    try {
      const ids = await patchIds(
        at,
        ["log", ...logOptions, "--no-walk", "--stdin"],
        commits.join("\n") + "\n"
      )
      const patches = new Map<string, string | undefined>(
        commits.map((commit) => [commit, undefined])
      )
      for (const { commit, patch } of ids) patches.set(commit, patch)
      return patches
    } catch (error) {
      if (!(error instanceof GitSilent) || error.code !== 128) throw error
      if (commits.length === 1) {
        console.warn(`git could not read commit ${commits[0]}`, error)
        return new Map<string, string | undefined>()
      }
      const middle = Math.floor(commits.length / 2)
      const [left, right] = await Promise.all([
        readPatches(at, commits.slice(0, middle)),
        readPatches(at, commits.slice(middle)),
      ])
      return new Map([...left, ...right])
    }
  })
}

/** Each readable base..head's non-merge changes, in no particular order. */
async function rangePatchesOf(
  at: string,
  ranges: ReadonlyArray<Range>,
  history?: History
): Promise<ReadonlyMap<string, ReadonlyArray<string>>> {
  const graph =
    history ??
    (await historyOf(
      at,
      ranges.flatMap(({ baseOid, headOid }) => [baseOid, headOid])
    ))
  const byRange = new Map<string, string[]>()
  const needed = new Set<string>()
  for (const { baseOid, headOid } of ranges) {
    if (!graph.held.has(baseOid) || !graph.held.has(headOid)) continue
    const base = graph.ancestors(baseOid)
    const commits = [...graph.ancestors(headOid)].filter((commit) => {
      const parents = graph.parents.get(commit)
      return parents && parents.length <= 1 && !base.has(commit)
    })
    byRange.set(`${baseOid}..${headOid}`, commits)
    for (const commit of commits) needed.add(commit)
  }
  const known = new Map<string, string | undefined>()
  const missing: string[] = []
  for (const commit of needed) {
    const key = `${at}\0${commit}`
    if (rangePatchMemo.has(key)) known.set(key, rangePatchMemo.get(key))
    else missing.push(commit)
  }
  rangePatchMemo = known
  if (missing.length) {
    try {
      for (const [commit, patch] of await readPatches(at, missing.sort()))
        known.set(`${at}\0${commit}`, patch)
    } catch (error) {
      console.warn("git could not read the reviewed commits", error)
    }
  }
  const patches = new Map<string, string[]>()
  for (const [range, commits] of byRange) {
    if (commits.every((commit) => known.has(`${at}\0${commit}`)))
      patches.set(
        range,
        commits.flatMap((commit) => known.get(`${at}\0${commit}`) ?? [])
      )
  }
  return patches
}

type Change = { fork: string; patch: string }

interface TipMemo {
  readonly changes: Map<string, Change | undefined>
  readonly firstParent: Map<string, ReadonlyMap<string, Set<string>>>
}

const tips = new Map<string, TipMemo>()
const patchWork = new SharedWork<ReadonlyMap<string, Set<string>>>()
const changeWork = new SharedWork<Change | undefined>()

/** The branch diff and its fork must come from the same merge base, including criss-cross merges. */
const changeOf = (at: string, from: string, tip: string, memo: TipMemo) =>
  once(
    changeWork,
    "web.range.change",
    `${at}\0${from}\0${tip}`,
    memo.changes,
    async () => {
      const fork = lines(
        await maybe(at, ["merge-base", "--end-of-options", from, tip])
      )[0]
      if (!fork) return undefined
      const change = (
        await patchIds(at, [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--end-of-options",
          fork,
          from,
        ])
      ).at(0)
      return change && { fork, patch: change.patch }
    }
  )

/** A fork excludes all of its ancestors, even when the fork is on a merge's second parent. */
const firstParentPatches = (
  at: string,
  tip: string,
  forks: string[],
  graph: History,
  memo: TipMemo
) => {
  const key = `${at}\0${tip}\0${forks.join(",")}`
  if (!memo.firstParent.has(key)) memo.firstParent.clear()
  return once(
    patchWork,
    "web.range.first-parent",
    key,
    memo.firstParent,
    async () => {
      const log = (fork: string) =>
        patchIds(at, [
          "log",
          "--first-parent",
          "-m",
          ...logOptions,
          "--end-of-options",
          `${fork}..${tip}`,
        ])
      const after = new Map<string, Set<string>>()
      let oldest: string | undefined
      let commit: string | undefined = tip
      for (const fork of forks) {
        const excluded = graph.ancestors(fork)
        if (graph.bound && !excluded.has(graph.bound)) {
          after.set(fork, new Set((await log(fork)).map(({ patch }) => patch)))
          continue
        }
        oldest ??= fork
        // The included first-parent commits form a prefix. Extend it only for an older fork.
        while (commit && graph.parents.has(commit) && !excluded.has(commit)) {
          oldest = fork
          commit = graph.parents.get(commit)?.[0]
        }
      }
      if (!oldest) return after
      const ids = await log(oldest)
      for (const fork of forks) {
        if (after.has(fork)) continue
        const patches = new Set<string>()
        const excluded = graph.ancestors(fork)
        for (const { commit: oid, patch } of ids)
          if (!excluded.has(oid)) patches.add(patch)
        after.set(fork, patches)
      }
      return after
    }
  )
}

const refWork = new SharedWork<string | undefined>()

/** Resolve a recorded branch name with Git, but take its tip from the history's refs. */
const defaultTipOf = async (
  at: string,
  baseRef: string,
  branches: History["branches"]
) => {
  const origin = branches.get("refs/remotes/origin/HEAD")
  if (origin) return origin
  const name = await shared(
    refWork,
    "web.range.default",
    `${at}\0${baseRef}`,
    async () =>
      lines(
        await maybe(at, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--symbolic-full-name",
          "--end-of-options",
          baseRef,
        ])
      )[0]
  )
  return name && branches.get(name)
}

const refsWork = new SharedWork<string>()

/** Every counted ref and its commit, once per load (concurrent loads share it). */
const countedRefs = (at: string) =>
  shared(refsWork, "web.range.refs", at, () =>
    must(at, [
      "for-each-ref",
      "--format=%(objectname) %(objecttype) %(refname)",
      ...COUNTED_REFS,
    ])
  )

type ReviewedHead = {
  readonly cycleId: string
  readonly baseRef: string
  readonly headOid: string
}

/** A range still open, or with no default branch to judge it by, is absent. */
async function rangeEnds(
  at: string,
  ranges: ReadonlyArray<ReviewedHead>,
  history?: History
): Promise<ReadonlyMap<string, RangeEnd>> {
  const graph =
    history ??
    (await historyOf(
      at,
      ranges.map((range) => range.headOid)
    ))
  const ends = new Map<string, RangeEnd>()
  const byTip = new Map<string, Map<string, string[]>>()
  await Promise.all(
    ranges.map(async ({ cycleId, headOid, baseRef }) => {
      const holding = graph.held.has(headOid)
        ? graph.tips.filter((tip) => graph.ancestors(tip).has(headOid))
        : []
      if (!holding.length) {
        ends.set(cycleId, "gone")
        return
      }
      const tip = await defaultTipOf(at, baseRef, graph.branches)
      if (!tip) return
      if (holding.includes(tip)) {
        ends.set(cycleId, "landed")
        return
      }
      let candidates = byTip.get(tip)
      if (!candidates) byTip.set(tip, (candidates = new Map()))
      for (const from of new Set([headOid, ...holding])) {
        const cycles = candidates.get(from) ?? []
        cycles.push(cycleId)
        candidates.set(from, cycles)
      }
    })
  )
  for (const tip of tips.keys()) if (!byTip.has(tip)) tips.delete(tip)
  await Promise.all(
    [...byTip].map(async ([tip, candidates]) => {
      const memo = tips.get(tip) ?? {
        changes: new Map(),
        firstParent: new Map(),
      }
      tips.set(tip, memo)
      const changes = await Promise.all(
        [...candidates].map(async ([from, cycles]) => ({
          change: await changeOf(at, from, tip, memo),
          cycles,
        }))
      )
      const forks = [
        ...new Set(
          changes.flatMap(({ change }) => (change ? [change.fork] : []))
        ),
      ].sort()
      if (!forks.length) return
      const patches = await firstParentPatches(at, tip, forks, graph, memo)
      for (const { change, cycles } of changes) {
        if (change && patches.get(change.fork)?.has(change.patch))
          for (const cycle of cycles) ends.set(cycle, "landed")
      }
    })
  )
  return ends
}

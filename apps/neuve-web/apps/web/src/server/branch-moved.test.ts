// Why: the overview offers "Start a review" as new work on the branch since a batch's review. A
// head that merely differs from the reviewed one is not new work: an unrelated branch or a reset
// behind the review must not count. This runs the rule on a real repository in a temporary
// directory: only a head that descends from the reviewed one, and is not it, counts.
//
// Why: "Waiting on you" stops counting a review whose work was merged or rewritten, and drops one a
// later review's range holds, so a wrong answer from git hides work a person still has to decide,
// or keeps finished work in the way. These run the git reads on real repositories: a merge, a
// squash merge of a branch tip that holds the reviewed head, a stacked pair squashed as one, a head
// on no branch (a ref of Neuve's own doesn't count), an isolated chat's commit held by its door ref
// until the chat rewrites it, a head the repository doesn't hold, and a range still open; and which
// reviewed commits descend from which. A git failure must never read as
// "gone" (that would empty the list), and a change already on the default branch before a branch
// forked is not that branch landing. A branch rebased with a changed commit leaves its older head
// gone, which is how only the newest review of a rebased branch counts. A rebase keeps each
// commit's patch-id, which is how a rebased review a later one carries says a newer one replaced it.
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, spyOn, test } from "bun:test"

import { movedPast } from "./branch-moved.server"
import { rangeReads } from "./range-done.server"
import { orNone } from "./reviews.server"

const directories: Array<string> = []
afterAll(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

/** A home of the test's own, so the owner's git config (signing, hooks) never shapes the commits. */
const home = mkdtempSync(join(tmpdir(), "branch-moved-home-"))
directories.push(home)

/** Fixed dates keep fork IDs stable and let a merge choose the newer of two merge bases. */
const gitAt = (at: string, date: string, ...args: Array<string>) => {
  const run = Bun.spawnSync(["git", "-C", at, ...args], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  })
  if (run.exitCode !== 0) throw new Error(run.stderr.toString())
  return run.stdout.toString().trim()
}

const git = (at: string, ...args: Array<string>) =>
  gitAt(at, "2025-01-01T00:00:00Z", ...args)

const commit = (at: string, file: string) => {
  writeFileSync(join(at, file), file)
  git(at, "add", file)
  git(at, "commit", "--quiet", "-m", file)
  return git(at, "rev-parse", "HEAD")
}

test("only a head that descends from the reviewed one is new work", async () => {
  const at = mkdtempSync(join(tmpdir(), "branch-moved-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  const reviewed = commit(at, "reviewed")
  const later = commit(at, "later")
  git(at, "checkout", "--quiet", "-b", "other", base)
  const unrelated = commit(at, "unrelated")

  expect(await movedPast(at, reviewed, later)).toBe(true)
  expect(await movedPast(at, reviewed, reviewed)).toBe(false)
  // Reset behind the review: the head is an ancestor, not a descendant.
  expect(await movedPast(at, reviewed, base)).toBe(false)
  // Another branch from before the review.
  expect(await movedPast(at, reviewed, unrelated)).toBe(false)
  // A revision the repository doesn't hold.
  expect(await movedPast(at, "f".repeat(40), later)).toBe(false)
})

// A cold load must batch overlapping histories without hiding open work or counting a rebase twice.
test("one history answers ancestry, merges, squashes, deleted branches and rebased ranges", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-done-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  // Merged: its head is in the default branch.
  git(at, "checkout", "--quiet", "-b", "merged")
  const merged = commit(at, "merged")
  git(at, "checkout", "--quiet", "main")
  git(at, "merge", "--quiet", "--no-ff", "-m", "merge", "merged")
  const fork = git(at, "rev-parse", "HEAD")
  git(at, "checkout", "--quiet", "-b", "topic")
  commit(at, "first")
  const before = commit(at, "second")
  git(at, "checkout", "--quiet", "main")
  // Squashed from a later tip: the reviewed head is behind the branch's tip.
  git(at, "checkout", "--quiet", "-b", "squashed")
  const squashedHead = commit(at, "squashed-1")
  commit(at, "squashed-2")
  // Stacked: the upper branch, holding the lower, landed as one squash.
  git(at, "checkout", "--quiet", "-b", "lower", "main")
  const lower = commit(at, "lower")
  git(at, "checkout", "--quiet", "-b", "upper")
  const upper = commit(at, "upper")
  git(at, "checkout", "--quiet", "main")
  for (const branch of ["squashed", "upper"]) {
    git(at, "merge", "--quiet", "--squash", branch)
    git(at, "commit", "--quiet", "-m", `squash ${branch}`)
  }
  const tip = git(at, "rev-parse", "HEAD")
  git(at, "rebase", "--quiet", "main", "topic")
  const after = git(at, "rev-parse", "HEAD")
  git(at, "checkout", "--quiet", "main")
  // Gone: rebased away, kept only by a ref of Neuve's own.
  git(at, "checkout", "--quiet", "-b", "gone")
  const gone = commit(at, "gone")
  git(at, "update-ref", `refs/neuve/reviews/${gone}`, gone)
  git(at, "checkout", "--quiet", "main")
  git(at, "branch", "--quiet", "-D", "gone")
  // Open: on a branch, not landed.
  git(at, "checkout", "--quiet", "-b", "open")
  const open = commit(at, "open")
  git(at, "checkout", "--quiet", "main")
  git(at, "update-ref", "refs/remotes/origin/main", "main")
  git(
    at,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main"
  )

  const range = (cycleId: string, headOid: string, baseRef = "abc1234") => ({
    cycleId,
    baseRef,
    headOid,
  })
  const ranges = [
    range("merged", merged),
    range("squashed", squashedHead),
    range("lower", lower),
    range("upper", upper),
    range("gone", gone),
    range("missing", "f".repeat(40)),
    range("open", open),
    range("before", before),
    range("after", after),
  ]
  const ended = async (of: typeof ranges) =>
    Object.fromEntries(await rangeReads().rangeEnds(at, of)) as Record<
      string,
      string
    >
  const expected = {
    merged: "landed",
    squashed: "landed",
    lower: "landed",
    upper: "landed",
    gone: "gone",
    missing: "gone",
    before: "gone",
  } as const
  const changes = [
    { baseOid: fork, headOid: before },
    { baseOid: tip, headOid: after },
    { baseOid: base, headOid: after },
    { baseOid: base, headOid: fork },
    { baseOid: base, headOid: "f".repeat(40) },
  ]
  const spawn = spyOn(Bun, "spawn")
  try {
    const { ancestryOf, rangeEnds, rangePatchesOf } = rangeReads()
    const descends = await ancestryOf(at, [
      ...ranges.map((range) => range.headOid),
      base,
      fork,
      tip,
    ])
    expect(descends(merged, after)).toBe(true)
    expect(descends(before, after)).toBe(false)
    expect(descends(squashedHead, tip)).toBe(false)
    expect(Object.fromEntries(await rangeEnds(at, ranges))).toEqual(expected)
    const patches = await rangePatchesOf(at, changes)
    expect(patches.size).toBe(4)
    expect(patches.get(`${base}..${fork}`)).toHaveLength(1)
    expect(patches.get(`${base}..${after}`)).toHaveLength(5)
    expect(patches.get(`${fork}..${before}`)).toHaveLength(2)
    expect(new Set(patches.get(`${fork}..${before}`))).toEqual(
      new Set(patches.get(`${tip}..${after}`))
    )
    const commands = spawn.mock.calls.flatMap(([args]) =>
      Array.isArray(args) && args[0] === "git" && args[2] === at
        ? [args[3]]
        : []
    )
    expect(commands).toHaveLength(26)
    expect(commands.filter((command) => command === "rev-list")).toHaveLength(1)
    expect(
      commands.filter((command) => command === "for-each-ref")
    ).toHaveLength(1)
    expect(commands.filter((command) => command === "log")).toHaveLength(2)
  } finally {
    spawn.mockRestore()
  }
  // The second read answers from what the first kept, the same.
  expect(await ended(ranges)).toEqual(expected)

  git(at, "tag", "-a", "-m", "retained", "retained", gone)
  expect((await ended(ranges)).gone).toBeUndefined()
  git(at, "tag", "-d", "retained")
  expect(await ended(ranges)).toEqual(expected)

  // Without origin/HEAD, a base ref that names a branch is the default branch; one that doesn't
  // leaves the range unplaced.
  git(at, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
  expect(
    await ended([
      range("named", merged, "main"),
      range("unnamed", merged, "abc1234"),
    ])
  ).toEqual({ named: "landed" })
})

test("which reviewed commits descend from which", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-ancestry-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  const middle = commit(at, "middle")
  const head = commit(at, "head")
  git(at, "checkout", "--quiet", "-b", "side", base)
  const side = commit(at, "side")
  const missing = "e".repeat(40)
  const descends = await rangeReads().ancestryOf(at, [
    base,
    middle,
    head,
    side,
    missing,
  ])
  expect(descends(base, head)).toBe(true)
  expect(descends(middle, head)).toBe(true)
  expect(descends(head, head)).toBe(true)
  expect(descends(head, middle)).toBe(false)
  expect(descends(side, head)).toBe(false)
  expect(descends(base, side)).toBe(true)
  expect(descends(missing, head)).toBe(false)
})

test("a directory git can't read says nothing: no range is gone, and the load falls back to none", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-silent-"))
  directories.push(at)
  const ranges = [{ cycleId: "c", baseRef: "main", headOid: "a".repeat(40) }]
  await expect(rangeReads().rangeEnds(at, ranges)).rejects.toThrow()
  await expect(
    rangeReads().ancestryOf(at, ["a".repeat(40), "b".repeat(40)])
  ).rejects.toThrow()
  await expect(
    rangeReads().rangePatchesOf(at, [
      { baseOid: "a".repeat(40), headOid: "b".repeat(40) },
    ])
  ).rejects.toThrow()
  expect(
    await orNone(
      rangeReads().rangeEnds(at, ranges),
      new Map(),
      "how the ranges ended"
    )
  ).toEqual(new Map())
})

test("an isolated chat's commit on its door ref stays open until the chat rewrites it", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-chat-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  commit(at, "base")
  git(at, "update-ref", "refs/remotes/origin/main", "main")
  git(
    at,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main"
  )
  // The door brings a chat's commit in under its own ref, never a branch.
  git(at, "checkout", "--quiet", "--detach")
  const chat = "refs/neuve/agents/0eeb3a94e21d-1-6c1f2a"
  const reviewed = commit(at, "chat")
  git(at, "update-ref", chat, reviewed)
  git(at, "update-ref", `${chat}-work`, reviewed)
  git(at, "update-ref", `refs/neuve/reviews/${reviewed}`, reviewed)
  git(at, "checkout", "--quiet", "main")
  const ended = async () =>
    Object.fromEntries(
      await rangeReads().rangeEnds(at, [
        { cycleId: "chat", baseRef: "main", headOid: reviewed },
      ])
    )
  expect(await ended()).toEqual({})

  // The chat amends its commit: the door's ref moves, and the reviewed head is on no ref that
  // counts, even while a stale copy of its working tree still sits on it.
  git(at, "checkout", "--quiet", "--detach", reviewed)
  git(at, "commit", "--quiet", "--amend", "-m", "chat, amended")
  git(at, "update-ref", chat, "HEAD")
  git(at, "checkout", "--quiet", "main")
  expect(await ended()).toEqual({ chat: "gone" })
})

test("a change the default branch had before the branch forked is not the branch landing", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-fork-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  commit(at, "base")
  git(at, "checkout", "--quiet", "-b", "earlier")
  const earlier = commit(at, "readded")
  git(at, "checkout", "--quiet", "main")
  // The default branch adds a file, then removes it.
  git(at, "merge", "--quiet", "--squash", "earlier")
  git(at, "commit", "--quiet", "-m", "squash earlier")
  git(at, "rm", "--quiet", "readded")
  git(at, "commit", "--quiet", "-m", "remove readded")
  // A branch forked after that adds the same file back: the same patch-id as the first commit.
  git(at, "checkout", "--quiet", "-b", "again")
  const again = commit(at, "readded")
  git(at, "checkout", "--quiet", "main")
  commit(at, "later")
  git(at, "update-ref", "refs/remotes/origin/main", "main")
  git(
    at,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main"
  )
  expect(
    Object.fromEntries(
      await rangeReads().rangeEnds(at, [
        { cycleId: "earlier", baseRef: "main", headOid: earlier },
        { cycleId: "again", baseRef: "main", headOid: again },
      ])
    )
  ).toEqual({ earlier: "landed" })
})

test("both squashes stay landed when main moves between ancestry and range ends", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-moved-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const oldFork = commit(at, "before")
  const squash = (branch: string) => {
    git(at, "checkout", "--quiet", "-b", branch)
    const headOid = commit(at, branch)
    git(at, "checkout", "--quiet", "main")
    git(at, "merge", "--quiet", "--squash", branch)
    git(at, "commit", "--quiet", "-m", `squash ${branch}`)
    return { cycleId: branch, baseRef: "main", headOid }
  }
  const old = squash("old")
  const newFork = commit(at, "c2")
  const newer = squash("new")
  expect(newFork < oldFork).toBe(true)

  const ranges = [old, newer]
  const commits = [oldFork, old.headOid, newFork, newer.headOid]
  const reads = rangeReads()
  await reads.ancestryOf(at, commits)
  commit(at, "moved")

  const landed = { new: "landed", old: "landed" } as const
  expect(Object.fromEntries(await reads.rangeEnds(at, ranges))).toEqual(landed)
  expect(Object.fromEntries(await rangeReads().rangeEnds(at, ranges))).toEqual(
    landed
  )
  const fresh = rangeReads()
  await fresh.ancestryOf(at, commits)
  expect(Object.fromEntries(await fresh.rangeEnds(at, ranges))).toEqual(landed)
})

test("a fork below the history bound excludes patches already reverted there", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-bound-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  commit(at, "readded")
  git(at, "revert", "--no-edit", "HEAD")
  const fork = git(at, "rev-parse", "HEAD")
  git(at, "checkout", "--quiet", "-b", "topic")
  git(at, "commit", "--allow-empty", "-m", "bound")
  const bound = git(at, "rev-parse", "HEAD")
  const head = commit(at, "readded")

  git(at, "checkout", "--quiet", "-b", "side", base)
  gitAt(at, "2025-01-01T00:00:04Z", "commit", "--allow-empty", "-m", "side")
  const side = git(at, "rev-parse", "HEAD")
  git(at, "checkout", "--quiet", "-b", "holding")
  git(at, "merge", "--quiet", "-m", "hold topic", "topic")
  commit(at, "extra")
  git(at, "checkout", "--quiet", "main")
  git(at, "merge", "--quiet", "-m", "merge side", "side")

  expect(git(at, "merge-base", head, "main")).toBe(fork)
  expect(git(at, "merge-base", "holding", "main")).toBe(side)
  expect(
    git(at, "log", "--first-parent", "-m", "-p", "--format=", `${fork}..main`)
  ).toBe("")

  const reads = rangeReads()
  await reads.ancestryOf(at, [bound, head])
  expect(
    await reads.rangeEnds(at, [
      { cycleId: "open", baseRef: "main", headOid: head },
    ])
  ).toEqual(new Map())
})

test("a branch rebased with a changed commit leaves the older head gone, and the rebased head open", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-rebase-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  git(at, "checkout", "--quiet", "-b", "topic")
  commit(at, "one")
  const before = commit(at, "two")
  git(at, "update-ref", "refs/remotes/origin/topic", "topic")
  // The default branch moves on; the branch is replayed onto it with "two" changed, and pushed.
  git(at, "checkout", "--quiet", "main")
  commit(at, "elsewhere")
  git(at, "checkout", "--quiet", "-B", "topic")
  git(at, "cherry-pick", "--quiet", `${base}..${before}~1`)
  writeFileSync(join(at, "two"), "different")
  git(at, "add", "two")
  git(at, "commit", "--quiet", "-m", "two, changed")
  const after = git(at, "rev-parse", "HEAD")
  git(at, "update-ref", "refs/remotes/origin/topic", "topic")
  git(at, "checkout", "--quiet", "main")
  git(at, "update-ref", "refs/remotes/origin/main", "main")
  git(
    at,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main"
  )
  expect(
    Object.fromEntries(
      await rangeReads().rangeEnds(at, [
        { cycleId: "before", baseRef: "main", headOid: before },
        { cycleId: "after", baseRef: "main", headOid: after },
      ])
    )
  ).toEqual({ before: "gone" })
})

// A damaged patch must not hide another range in the batch or become a cached empty answer.
test("an unreadable change is absent until its blob is restored", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-blob-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  const good = commit(at, "good")
  const bad = commit(at, "bad")
  const blob = git(at, "rev-parse", "HEAD:bad")
  const path = join(at, ".git", "objects", blob.slice(0, 2), blob.slice(2))
  const ranges = [good, bad].map((headOid) => ({ baseOid: base, headOid }))
  renameSync(path, path + ".saved")
  const partial = await rangeReads().rangePatchesOf(at, ranges)
  expect(partial.get(`${base}..${good}`)).toHaveLength(1)
  expect(partial.has(`${base}..${bad}`)).toBe(false)
  renameSync(path + ".saved", path)
  expect(
    (await rangeReads().rangePatchesOf(at, ranges)).get(`${base}..${bad}`)
  ).toHaveLength(2)
})

test("a rebase keeps each commit's patch-id; a changed commit doesn't", async () => {
  const at = mkdtempSync(join(tmpdir(), "range-rebase-"))
  directories.push(at)
  git(at, "init", "--quiet", "-b", "main")
  const base = commit(at, "base")
  git(at, "checkout", "--quiet", "-b", "before")
  commit(at, "one")
  const before = commit(at, "two")
  // The default branch moves on; the branch is replayed onto it, with one more commit.
  git(at, "checkout", "--quiet", "main")
  const moved = commit(at, "elsewhere")
  git(at, "checkout", "--quiet", "-b", "after")
  git(at, "cherry-pick", "--quiet", `${base}..${before}`)
  const after = commit(at, "three")
  // Another branch changes "two" before replaying.
  git(at, "checkout", "--quiet", "-b", "changed", moved)
  commit(at, "one")
  writeFileSync(join(at, "two"), "different")
  git(at, "add", "two")
  git(at, "commit", "--quiet", "-m", "two, changed")
  const changed = git(at, "rev-parse", "HEAD")
  const patches = await rangeReads().rangePatchesOf(at, [
    { baseOid: base, headOid: before },
    { baseOid: moved, headOid: after },
    { baseOid: moved, headOid: changed },
  ])
  const of = (range: string) => new Set(patches.get(range))
  const gone = [...of(`${base}..${before}`)]
  expect(gone).toHaveLength(2)
  expect(gone.every((patch) => of(`${moved}..${after}`).has(patch))).toBe(true)
  expect(gone.every((patch) => of(`${moved}..${changed}`).has(patch))).toBe(
    false
  )
})

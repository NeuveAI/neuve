/** The browser-storage comment repository keeps valid comments across desks. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { createStore } from "jotai"

import { reviewCommentFixtures } from "@workspace/ui/fixtures/review-batch.fixtures"
import {
  createLocalReviewCommentRepository,
  validStoredRecords,
} from "@workspace/ui/neuve/review-comments/repository"

/** A minimal browser storage for jotai's JSON storage (Bun has none). */
const backing = new Map<string, string>()
const storage = {
  getItem: (key: string) => backing.get(key) ?? null,
  setItem: (key: string, value: string) => void backing.set(key, value),
  removeItem: (key: string) => void backing.delete(key),
}
// Other test files share this process: the stand-in window leaves with this one.
beforeAll(
  () => void Object.assign(globalThis, { window: { localStorage: storage } })
)
afterAll(() => void Reflect.deleteProperty(globalThis, "window"))

const repository = createLocalReviewCommentRepository("comments.test")

beforeEach(() => backing.clear())

/** A desk's store: each unit gets a fresh one. */
function deskStore() {
  const store = createStore()
  store.sub(repository.recordsAtom, () => {})
  return store
}

test("a comment written on one unit is still there after switching units", () => {
  const record = reviewCommentFixtures[0]!
  deskStore().set(repository.saveAtom, record)
  expect(deskStore().get(repository.recordsAtom)).toEqual([record])
})

test("one invalid stored record is skipped; the rest are kept", () => {
  const valid = reviewCommentFixtures[1]!
  const broken = {
    ...reviewCommentFixtures[0],
    id: "rc_broken",
    author: { kind: "agent", id: "i1", name: "I1", initials: "I1" },
  }
  const kept = validStoredRecords([valid, broken, "junk"], [])
  expect(kept.map((record) => record.id)).toEqual([valid.id])
})

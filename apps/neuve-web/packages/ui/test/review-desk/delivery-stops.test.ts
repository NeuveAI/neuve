/**
 * The desk never opens a unit on a stop it has nothing for: the stored
 * setting is held to the stops the payload offers, the deepest offered stop
 * below it showing, while the setting keeps its value. A payload built
 * without `stops` still offers all four. The desk dial writes the setting
 * where the stop resolved for the unit's language.
 */
import { describe, expect, test } from "bun:test"
import { atom, createStore } from "jotai"

import {
  setDeliveryStopAtom,
  shownDeliveryStop,
} from "@workspace/ui/neuve/review-desk/delivery/delivery-state"
import type {
  DeliveryPayload,
  DeliverySettings,
  DeliveryStop,
} from "@workspace/ui/neuve/shared/delivery"

const GUIDED: DeliverySettings = { workspaceDefault: "guided", byLanguage: {} }
const FACTS = [{ kind: "text" as const, text: "Commit retries." }]
const factsOnly: DeliveryPayload = { stops: ["facts"], facts: FACTS }
const factsGuided: DeliveryPayload = {
  stops: ["facts", "guided"],
  facts: FACTS,
}

describe("shownDeliveryStop", () => {
  test("a reader default of Guided shows Facts on a Facts-only unit", () => {
    expect(shownDeliveryStop(GUIDED, factsOnly)).toBe("facts")
  })

  test("a reader default of Guided shows Guided on a Facts-plus-Guided unit", () => {
    expect(shownDeliveryStop(GUIDED, factsGuided)).toBe("guided")
  })

  test("a stop not offered shows the deepest offered stop below it", () => {
    expect(
      shownDeliveryStop(
        { workspaceDefault: "explained", byLanguage: {} },
        factsGuided
      )
    ).toBe("facts")
    expect(
      shownDeliveryStop(GUIDED, {
        stops: ["facts", "briefed", "explained"],
        facts: FACTS,
      })
    ).toBe("explained")
  })

  test("a payload without stops offers all four", () => {
    expect(shownDeliveryStop(GUIDED, { facts: FACTS })).toBe("guided")
  })
})

describe("setDeliveryStopAtom", () => {
  function pick(
    settings: DeliverySettings,
    stop: DeliveryStop,
    unit: { language?: string; offered?: ReadonlyArray<DeliveryStop> } = {}
  ) {
    const store = createStore()
    const source = atom(settings)
    store.set(setDeliveryStopAtom, {
      unitId: "u",
      language: unit.language,
      stop,
      source,
      offered: unit.offered,
    })
    return store.get(source)
  }

  test("a language with its own stop stores the pick there", () => {
    expect(
      pick(
        { workspaceDefault: "briefed", byLanguage: { go: "explained" } },
        "facts",
        { language: "go" }
      )
    ).toEqual({ workspaceDefault: "briefed", byLanguage: { go: "facts" } })
  })

  test("a language that follows the default stores the pick as the default", () => {
    expect(
      pick(
        { workspaceDefault: "briefed", byLanguage: { go: "explained" } },
        "facts",
        { language: "hcl" }
      )
    ).toEqual({ workspaceDefault: "facts", byLanguage: { go: "explained" } })
    expect(pick(GUIDED, "briefed")).toEqual({
      workspaceDefault: "briefed",
      byLanguage: {},
    })
  })

  test("picking the stop a unit shows keeps the stored stop it was held from", () => {
    expect(pick(GUIDED, "facts", { offered: factsOnly.stops })).toEqual(GUIDED)
  })

  test("a stored stop a unit doesn't offer shows less there and returns where offered", () => {
    const stored = pick({ workspaceDefault: "facts", byLanguage: {} }, "guided")
    expect(stored.workspaceDefault).toBe("guided")
    expect(shownDeliveryStop(stored, factsOnly)).toBe("facts")
    expect(shownDeliveryStop(stored, factsGuided)).toBe("guided")
  })
})

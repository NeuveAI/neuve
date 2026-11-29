/**
 * A page with no provider of its own reads the real setting; a subtree under
 * the provider reads the atom it was given.
 */
import { expect, test } from "bun:test"
import { atom, createStore } from "jotai"
import { createElement } from "react"
import { renderToString } from "react-dom/server"

import {
  DEFAULT_DELIVERY_SETTINGS,
  DeliverySettingsAtomProvider,
  deliverySettingsAtom,
  useDeliverySettingsAtom,
} from "@workspace/ui/neuve/shared/delivery"
import type { DeliverySettingsAtom } from "@workspace/ui/neuve/shared/delivery"

/** The atom a component reads, alone or under a provider of `provided`. */
function atomRead(provided?: DeliverySettingsAtom) {
  let read: unknown
  const probe = createElement(function Probe() {
    read = useDeliverySettingsAtom()
    return null
  })
  renderToString(
    provided
      ? createElement(DeliverySettingsAtomProvider, { value: provided }, probe)
      : probe
  )
  return read
}

test("the real setting is the one read, with every language following the default", () => {
  expect(atomRead()).toBe(deliverySettingsAtom)
  // An unmounted store holds the initial value (storage is read on mount).
  expect(createStore().get(deliverySettingsAtom)).toEqual(
    DEFAULT_DELIVERY_SETTINGS
  )
})

test("a subtree under the provider reads the atom it was given", () => {
  const provided = atom(DEFAULT_DELIVERY_SETTINGS)
  expect(atomRead(provided)).toBe(provided)
})

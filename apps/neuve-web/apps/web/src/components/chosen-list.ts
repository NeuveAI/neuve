import { useLocation } from "@tanstack/react-router"
import type { ReviewsFilter } from "@workspace/ui/neuve/types"

/**
 * The list the address asks the Reviews page (`/`) for now, and its page.
 * The router moves the address when a navigation starts, before any load
 * it waits on settles, so a press on the filter shows here at once. Absent
 * while the address is anywhere else, a single review's included.
 */
export function useChosenList():
  { readonly filter: ReviewsFilter; readonly page: number } | undefined {
  const filter = useLocation({
    select: (location): ReviewsFilter | undefined =>
      location.pathname === "/" && location.search.cycle === undefined
        ? (location.search.filter ?? "waiting")
        : undefined,
  })
  const page = useLocation({ select: (location) => location.search.page ?? 1 })
  return filter === undefined ? undefined : { filter, page }
}

import * as React from "react"

/**
 * Router-agnostic navigation for UI-package screens.
 *
 * Screens describe *where* a link goes; the host decides *how* to get there.
 * The app injects a TanStack Router `Link` adapter; Storybook uses the plain
 * anchor fallback below.
 */
export type NeuveDestination =
  /** The repository's reviews, `/`: a page of "Waiting on you", or of every review (`all`). */
  | {
      to: "reviews"
      page?: number
      filter?: "all"
      /** A section of the page, e.g. the list. */
      section?: "reviews"
    }
  | {
      to: "overview"
      /**
       * One batch of a review. Pages always name it: without it, `/`
       * opens the Reviews page.
       */
      batchId?: string
      /** A section of the overview, e.g. the lane bar. */
      section?: "lanes"
    }
  | { to: "unit"; unitId: string }
  /** What a new commit asks of the reviewer (commit lineage). */
  | { to: "changes"; commit: string; fromRevisionId?: string }
  /** Workspace settings (the Review delivery section). */
  | { to: "settings" }

export type NeuveLinkProps = Omit<
  React.ComponentPropsWithoutRef<"a">,
  "href"
> & {
  destination: NeuveDestination
}

export type NeuveLinkComponent = React.ComponentType<NeuveLinkProps>

export function destinationHref(destination: NeuveDestination) {
  switch (destination.to) {
    case "reviews": {
      const query = new URLSearchParams()
      if (destination.filter) query.set("filter", destination.filter)
      if (destination.page && destination.page > 1)
        query.set("page", String(destination.page))
      const search = query.size > 0 ? `?${query}` : ""
      return `/${search}${destination.section ? `#${destination.section}` : ""}`
    }
    case "overview": {
      const page = destination.batchId ? `/batch/${destination.batchId}` : "/"
      return `${page}${destination.section ? `#${destination.section}` : ""}`
    }
    case "unit":
      return `/review/${destination.unitId}`
    case "changes":
      return `/changes/${destination.commit}${destination.fromRevisionId ? `?${new URLSearchParams({ fromRevisionId: destination.fromRevisionId })}` : ""}`
    case "settings":
      return "/settings"
  }
}

function AnchorLink({ destination, ...props }: NeuveLinkProps) {
  return <a href={destinationHref(destination)} {...props} />
}

const NeuveLinkContext = React.createContext<NeuveLinkComponent>(AnchorLink)

export function NeuveLinkProvider({
  component,
  children,
}: {
  component: NeuveLinkComponent
  children: React.ReactNode
}) {
  return (
    <NeuveLinkContext.Provider value={component}>
      {children}
    </NeuveLinkContext.Provider>
  )
}

export function NeuveLink(props: NeuveLinkProps) {
  const Link = React.useContext(NeuveLinkContext)
  return <Link {...props} />
}

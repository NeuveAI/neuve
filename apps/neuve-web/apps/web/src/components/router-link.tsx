import { Link } from "@tanstack/react-router"

import type { NeuveLinkProps } from "@workspace/ui/neuve/shared/nav-link"

/** Adapts UI-package destinations onto typed TanStack Router links. */
export function RouterLink({ destination, ...props }: NeuveLinkProps) {
  switch (destination.to) {
    case "reviews":
      return (
        <Link
          to="/"
          search={{
            page:
              destination.page && destination.page > 1
                ? destination.page
                : undefined,
            filter: destination.filter,
          }}
          hash={destination.section}
          // Only the page and filter on screen are current: the default loose
          // match would mark every page whose query is a subset of this one.
          activeOptions={{
            exact: true,
            includeSearch: true,
            explicitUndefined: true,
          }}
          {...props}
        />
      )
    case "overview":
      if (destination.batchId)
        return (
          <Link
            to="/batch/$batchId"
            params={{ batchId: destination.batchId }}
            hash={destination.section}
            {...props}
          />
        )
      return <Link to="/" hash={destination.section} {...props} />
    case "changes":
      return (
        <Link
          to="/changes/$commit"
          params={{ commit: destination.commit }}
          search={{ fromRevisionId: destination.fromRevisionId }}
          {...props}
        />
      )
    case "settings":
      return <Link to="/settings" {...props} />
    case "unit":
      return (
        <Link
          to="/review/$unitId"
          params={{ unitId: destination.unitId }}
          {...props}
        />
      )
  }
}

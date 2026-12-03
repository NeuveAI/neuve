import { createServerEntry } from "@tanstack/react-start/server-entry"
import {
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server"

import { endQuietlyOnClientClose } from "@/server/client-closed"
import { frameOnlyFromOwnOrigin } from "@/server/framing"

/**
 * Start's manifest names its scripts, preloads and stylesheets under the base
 * Vite built for; a production build serves under the base read when it runs
 * (`vite.config.ts`), so each of those URLs moves under it.
 */
const underBase = ({ url }: { url: string }) => {
  const base = import.meta.env.BASE_URL
  return url.startsWith(base) || !url.startsWith("/")
    ? url
    : `${base}${url.slice(1)}`
}

/**
 * The server entry: Start's own handler, except that a client closing the
 * connection ends its request quietly instead of logging an unhandled 500
 * (`src/server/client-closed.ts`), and that only a page of the app's own
 * origin may frame what it answers (`src/server/framing.ts`).
 */
export default createServerEntry({
  fetch: frameOnlyFromOwnOrigin(
    endQuietlyOnClientClose(
      createStartHandler({
        handler: defaultStreamHandler,
        transformAssets: underBase,
      })
    )
  ),
})

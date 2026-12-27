import { createFileRoute } from "@tanstack/react-router"

import { conditionArtefact } from "@/server/proof-artefact.server"

export const Route = createFileRoute("/api/proof/review/$packetId/$hash")({
  server: {
    handlers: {
      GET: ({ request, params }) => conditionArtefact(request, params),
    },
  },
})

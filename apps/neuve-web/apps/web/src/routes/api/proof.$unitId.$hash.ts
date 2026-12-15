import { createFileRoute } from "@tanstack/react-router"

import { proofArtefact } from "@/server/proof-artefact.server"

export const Route = createFileRoute("/api/proof/$unitId/$hash")({
  server: {
    handlers: {
      GET: ({ request, params }) => proofArtefact(request, params),
    },
  },
})

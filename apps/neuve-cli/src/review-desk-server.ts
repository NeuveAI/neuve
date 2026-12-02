import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { reviewFetch } from "../../neuve-web/apps/web/serve-handler.ts";
import { diagnoseDesk } from "./review-desk-config.ts";
import { CLI_VERSION } from "./cli-version.ts";

const serverEntry = z.object({
  default: z.object({
    fetch: z.custom<(request: Request) => Response | Promise<Response>>(
      (value) => typeof value === "function",
    ),
  }),
});

/** Load one desk for this process. The web server reads its base and repository on import. */
export const loadDeskFetch = async (directory: string, base: string) => {
  const client = await realpath(join(directory, "client"));
  process.env.NEUVE_REVIEW_BASE = base;
  const entry = serverEntry.parse(
    await import(pathToFileURL(join(directory, "server/server.js")).href),
  );
  return reviewFetch(client, base, (request) => entry.default.fetch(request));
};

/** Serve one project's installed desk, owned by the workspace over its IPC connection. */
export const runWorkspaceReviewWeb = async (): Promise<number> => {
  const base = process.env.NEUVE_REVIEW_BASE;
  if (
    !base ||
    !/^\/review\/[a-f0-9]{64}\/$/.test(base) ||
    !process.send ||
    !process.connected
  )
    throw new Error(
      "The review web app requires its workspace IPC channel and project base.",
    );
  const desk = await diagnoseDesk(CLI_VERSION);
  if (desk.kind !== "ready") throw new Error(`${desk.detail}\n${desk.fix}`);
  const fetch = await loadDeskFetch(desk.directory, base);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch,
  });
  const stop = () => {
    void server.stop(true).then(() => process.exit(0));
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, stop);
  process.on("disconnect", stop);
  if (process.connected)
    process.send({
      kind: "review-ready",
      url: `http://127.0.0.1:${server.port}${base}`,
    });
  else stop();
  return 0;
};

import { expect, test } from "bun:test";
import {
  laneWorkspaceCommand,
  reviewWebCheckout,
  reviewWebProcess,
} from "../src/workspace-child.ts";

test("the lane launches its compiled workspace without Bun or cli.ts", () => {
  const command = laneWorkspaceCommand(
    "/scratch/bin/neuve",
    "/lane",
    "/scratch/profile.json",
    "/scratch/project",
  );
  expect(command).toEqual([
    "/scratch/bin/neuve",
    "workspace",
    "--source",
    "/lane",
    "--profile",
    "/scratch/profile.json",
    "--repo",
    "/scratch/project",
    "--web-port",
    "0",
    "--port",
    "0",
    "--loopback",
  ]);
});

const code = {
  kind: "source",
  executable: "/bin/bun",
  source: "/checkout",
} as const;
const directory = "/builds/project";

test("a compiled workspace with --source still serves its own review desk", () => {
  const checkout = reviewWebCheckout(true, code);
  expect(checkout).toBeUndefined();
  expect(
    reviewWebProcess("/project", checkout && { ...checkout, directory }),
  ).toEqual({
    command: [process.execPath, "workspace", "review-web"],
    cwd: "/project",
  });
});

test("an uncompiled workspace builds and serves from its checkout", () => {
  const checkout = reviewWebCheckout(false, code);
  expect(checkout).toEqual({ executable: "/bin/bun", source: "/checkout" });
  expect(
    reviewWebProcess("/project", checkout && { ...checkout, directory }),
  ).toEqual({
    command: [
      "/bin/bun",
      "--no-env-file",
      "/checkout/apps/neuve-web/apps/web/serve.ts",
      directory,
    ],
    cwd: "/checkout/apps/neuve-web/apps/web",
  });
});

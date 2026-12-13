import { mkdir, realpath } from "node:fs/promises";
import {
  installationSchema,
  storeSetupLayout,
  validateInstallationState,
} from "@neuve/records-core/installation";
import { writePrivateEnvironment } from "./private-environment.ts";

export * from "@neuve/records-core/installation";

/**
 * Setup's one writer of its record: `<store>/setup/config.json`, private to the user, after the
 * folder is checked. Tests that need a set-up repository call it too.
 */
export const writeInstallation = async (
  repository: string,
  binaries: Readonly<{ cliBinary: string; graphBinary: string }>,
) => {
  const owner = await realpath(repository);
  const layout = await storeSetupLayout(owner);
  if (layout === undefined)
    throw new Error(`${owner} has no Git directory to keep Neuve's setup in.`);
  const installation = installationSchema.parse({
    schemaVersion: 4,
    repository: owner,
    cliBinary: binaries.cliBinary,
    graphBinary: binaries.graphBinary,
  });
  await validateInstallationState(layout);
  await mkdir(layout.directory, { recursive: true, mode: 0o700 });
  await validateInstallationState(layout);
  await writePrivateEnvironment(
    layout.config,
    JSON.stringify(installation, null, 2) + "\n",
  );
  return { layout, installation };
};

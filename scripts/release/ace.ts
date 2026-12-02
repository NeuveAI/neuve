import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { collectNpm, noticeTable } from "./notices.ts";

/** Finish the production app with its release version and the licenses for its bundled modules. */
export const writeAceMetadata = async (input: {
  root: string;
  appRoot: string;
  directory: string;
  version: string;
}) => {
  const vite = join(input.directory, "app/.vite");
  const modules = z
    .array(z.string())
    .parse(JSON.parse(await readFile(join(vite, "modules.json"), "utf8")));
  // CSS imports are inlined by Tailwind and do not appear in Rollup's module graph.
  const ui = join(input.root, "packages/ui/package.json");
  const css = ["tailwindcss", "tw-animate-css", "shadcn"].map((name) =>
    dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`, ui))),
  );
  const notices = join(input.directory, "notices");
  await mkdir(notices, { recursive: true });
  const { packages, workspaceNotices } = await collectNpm({
    root: input.root,
    notices,
    inputs: [...modules.map((path) => resolve(input.appRoot, path)), ...css],
    fallback: {
      "electrobun@1.18.1": join(
        input.root,
        "apps/desktop/licenses/electrobun.txt",
      ),
      "@pierre/theming@0.0.1": join(
        input.root,
        "apps/desktop/licenses/apache-2.0.txt",
      ),
    },
  });
  await copyFile(
    join(input.appRoot, "UPSTREAM-LICENSE"),
    join(notices, "LICENSE"),
  );
  await writeFile(
    join(notices, "THIRD_PARTY_NOTICES.md"),
    [
      "# Third-party notices",
      "",
      `Neuve ${input.version} includes [Ace's browser app](https://github.com/githubnext/ace) under the [MIT license](LICENSE).`,
      "",
      noticeTable(packages),
      "",
      ...workspaceNotices.map((path) => `- [${path}](${path})`),
      "",
    ].join("\n"),
  );
  await writeFile(join(input.directory, "version"), `${input.version}\n`);
  await rm(vite, { recursive: true });
};

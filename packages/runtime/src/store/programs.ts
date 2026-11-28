import { join } from "node:path";
import { z } from "zod";
import { AbsoluteFolder, AccountName } from "../account.ts";
import {
  StoreError,
  neuveFolder,
  readJson,
  unlinkIfPresent,
  writeJson,
} from "./files.ts";

/**
 * The Codex program set with `neuve auth program`, kept beside the account records.
 * Codex asks it first ([finding the program](../../../../process/proposals/codex-runtime.md#finding-the-program)).
 */
const Programs = z.strictObject({
  version: z.literal(1),
  programs: z.record(AccountName, AbsoluteFolder),
});
const codex = AccountName.parse("codex");
export const programsPath = (home: string) =>
  join(neuveFolder(home), "accounts", "programs.json");

export function programPath(home: string): string | undefined {
  return readJson(home, programsPath(home), Programs)?.programs[codex];
}

/** Sets the Codex program, or forgets it when `path` is absent. */
export function setProgramPath(home: string, path: string | undefined): void {
  if (path !== undefined && !AbsoluteFolder.safeParse(path).success)
    throw new StoreError({ message: "Set the program by its absolute path." });
  readJson(home, programsPath(home), Programs);
  if (path === undefined) unlinkIfPresent(programsPath(home));
  else
    writeJson(home, programsPath(home), {
      version: 1,
      programs: { [codex]: path },
    });
}

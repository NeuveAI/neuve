import {
  IMPORT_TARGET_KINDS,
  type RelationsIndex,
} from "../../src/relations.ts";

/** The index's stored row for one import of one file; undefined where it stores none. */
export const storedImport = (
  index: RelationsIndex,
  path: string,
  specifier: string,
) => {
  const { imports, strings } = index;
  const at = imports.path.findIndex(
    (ref, row) =>
      strings[ref] === path && strings[imports.specifier[row]!] === specifier,
  );
  return at === -1
    ? undefined
    : {
        kind: String(IMPORT_TARGET_KINDS[imports.kind[at]!]),
        target: strings[imports.target[at]!] ?? null,
        name: strings[imports.name[at]!] ?? null,
      };
};

import { symlinkSync, unlinkSync } from "node:fs";
import {
  captureOutlineSource,
  outlineExecutable,
} from "../../../src/graph-outline.ts";
const [replacement, link] = Bun.argv.slice(2);
if (!replacement || !link) throw new Error("Missing fixture arguments");
const firstKey = captureOutlineSource().key;
const firstExecutable = outlineExecutable();
unlinkSync(link);
symlinkSync(replacement, link);
console.log(
  JSON.stringify({
    firstKey,
    secondKey: captureOutlineSource().key,
    firstExecutable,
  }),
);

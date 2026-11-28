import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import {
  fieldPath,
  objectEntries,
  readCompatible,
  safeRead,
  sameStep,
  sayOnce,
  type Path,
  type ReadOptions,
} from "./compatible-read.ts";

type Drops = ReadonlyArray<Path>;

/** Refuse a destructive update without exposing any stored values. */
const cannotPreserve = (): never => {
  sayOnce(
    "compatible-read",
    "neuve: compatibility mode; leaving this update to a newer build because it cannot preserve that build's fields",
    (line) => process.stderr.write(`${line}\n`),
  );
  throw new Error(
    "This update cannot preserve newer fields; leave it to a newer build",
  );
};

type PreservationOptions = ReadOptions & {
  /** Stable domain keys for arrays whose entries this operation updates or reorders. */
  readonly arrayKeys?: Readonly<Record<string, ReadonlyArray<string>>>;
};

const same = isDeepStrictEqual;

/** Restore only the reported unknown paths, never stale known fields. */
const restore = (
  stored: unknown,
  before: unknown,
  next: unknown,
  paths: Drops,
  options: PreservationOptions,
  location: Path = [],
  ancestors: ReadonlyMap<unknown, unknown> = new Map(),
): unknown => {
  if (ancestors.has(next)) return ancestors.get(next);
  if (paths.some((path) => path.length === 0)) return structuredClone(stored);
  if (paths.length === 0) return next;
  if (stored instanceof Map) {
    if (!(before instanceof Map) || !(next instanceof Map))
      return cannotPreserve();
    const result = new Map(next);
    const nestedAncestors = new Map(ancestors).set(next, result);
    for (const [key, item] of stored) {
      const nested = paths
        .filter((path) => sameStep(path[0], key))
        .map((path) => path.slice(1));
      if (nested.length === 0) continue;
      if (!before.has(key) || !next.has(key)) return cannotPreserve();
      result.set(
        key,
        restore(
          item,
          before.get(key),
          next.get(key),
          nested,
          options,
          [...location, key],
          nestedAncestors,
        ),
      );
    }
    return result;
  }
  // Sets have no stable entry identity after parsing or updates. Refuse before publication.
  if (stored instanceof Set) return cannotPreserve();
  if (Array.isArray(stored)) {
    if (!Array.isArray(next) || !Array.isArray(before)) return cannotPreserve();
    const result: unknown[] = [...next];
    const nestedAncestors = new Map(ancestors).set(next, result);
    const keys = options.arrayKeys?.[fieldPath(location)];
    const identity = (item: unknown) => {
      const object = objectEntries(item);
      if (
        object === undefined ||
        keys === undefined ||
        keys.some((key) => object[key] === undefined)
      )
        return cannotPreserve();
      return keys.map((key) => object[key]);
    };
    const used = new Set<number>();
    for (let index = 0; index < stored.length; index++) {
      const nested = paths
        .filter((path) => sameStep(path[0], index))
        .map((path) => path.slice(1));
      if (nested.length === 0) continue;
      const matches = next.flatMap((item, at) =>
        (
          keys === undefined
            ? same(before[index], item)
            : same(identity(before[index]), identity(item))
        )
          ? [at]
          : [],
      );
      const at =
        keys === undefined && same(before[index], next[index])
          ? index
          : matches.length === 1
            ? matches[0]
            : undefined;
      if (at === undefined || used.has(at)) return cannotPreserve();
      used.add(at);
      result[at] = restore(
        stored[index],
        before[index],
        next[at],
        nested,
        options,
        [...location, at],
        nestedAncestors,
      );
    }
    return result;
  }
  const oldObject = objectEntries(stored);
  const beforeObject = objectEntries(before);
  const newObject = objectEntries(next);
  if (
    oldObject === undefined ||
    beforeObject === undefined ||
    newObject === undefined
  )
    return cannotPreserve();
  const keys = new Set([
    ...Reflect.ownKeys(newObject),
    ...paths.map((path) =>
      typeof path[0] === "symbol" ? path[0] : String(path[0]),
    ),
  ]);
  const result: Record<string, unknown> = {};
  const nestedAncestors = new Map(ancestors).set(next, result);
  for (const key of keys)
    Object.defineProperty(result, key, {
      value: restore(
        oldObject[key],
        beforeObject[key],
        newObject[key],
        paths
          .filter((path) => sameStep(path[0], key))
          .map((path) => path.slice(1)),
        options,
        [...location, key],
        nestedAncestors,
      ),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return result;
};

/** Strictly validate this build's update, then put back the stored keys the read dropped. */
export const preserveUnknown = <T>(
  schema: z.ZodType<T>,
  stored: unknown,
  next: unknown,
  options: PreservationOptions = {},
): unknown => {
  const read = readCompatible(schema, stored, options);
  if (!read.success) throw read.error;
  const known = schema.parse(next);
  if (
    read.occurrences.some((drop) =>
      drop.steps.some((step) => step.role === "map-key"),
    )
  )
    return cannotPreserve();
  const merged = restore(
    stored,
    read.data,
    known,
    read.occurrences.map((drop) => drop.steps.map((step) => step.key)),
    options,
  );
  // A union branch change may make an old unknown key meaningful to this build. Never let it
  // override a known change or silently become a different kind of stored value.
  const checked = safeRead(schema, merged, { notice: false });
  if (!checked.success || !same(checked.data, known)) return cannotPreserve();
  return merged;
};

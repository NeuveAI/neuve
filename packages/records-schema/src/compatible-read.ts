import { z } from "zod";
import { captureRefusal, type RefusedShape } from "./compatibility-refusals.ts";
import { schemaEdges, transformingInput } from "./reader-shapes.ts";

/** Shared by synchronous readers and Effect's store notices. No payload values enter a notice. */
const said = new Set<string>();
export const sayOnce = <A>(
  key: string,
  line: string,
  emit: (line: string) => A,
) => {
  if (said.has(key)) return undefined;
  said.add(key);
  return emit(line);
};

export type Path = ReadonlyArray<unknown>;

export const sameStep = (left: unknown, right: unknown) =>
  left === right || (Number.isNaN(left) && Number.isNaN(right));

type Step =
  | {
      readonly role: "field" | "index" | "entry";
      readonly key: string | number | symbol;
    }
  | { readonly role: "map-key" | "map-value"; readonly key: unknown }
  | { readonly role: "set"; readonly key: number };
type Drop = { readonly steps: ReadonlyArray<Step>; readonly notice: string };
type UnionBranch = {
  readonly kind: "union";
  readonly path: string;
  readonly steps: ReadonlyArray<Step>;
  readonly union: z.ZodUnion;
  readonly input: unknown;
  readonly schema: z.core.$ZodType;
  readonly hasChoice: boolean;
};
type Branch =
  | UnionBranch
  | {
      readonly kind: "pipe";
      readonly schema: z.ZodPipe;
      readonly input: unknown;
      readonly value: unknown;
    };
type Copy = {
  readonly value: unknown;
  readonly drops: ReadonlyArray<Drop>;
  readonly branches: ReadonlyArray<Branch>;
  readonly refusals: ReadonlyArray<RefusedShape>;
};
type Ancestor = {
  readonly schema: z.core.$ZodType;
  readonly input: unknown;
  readonly copy: unknown;
};
type Child = {
  readonly schema: z.core.$ZodType;
  readonly input: unknown;
  readonly step: Step;
  readonly publicStep: string;
  readonly put: (value: unknown) => void;
};

export const fieldPath = (path: Path) =>
  path
    .map((key) =>
      typeof key === "string" && /^[a-zA-Z_$][\w$]*$/.test(key)
        ? key
        : `[${JSON.stringify(String(key))}]`,
    )
    .join(".");

const isPlainObject = (value: unknown): value is Record<PropertyKey, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

export const objectEntries = (
  value: unknown,
): Record<PropertyKey, unknown> | undefined => {
  if (!isPlainObject(value)) return undefined;
  const output: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(value))
    Object.defineProperty(output, key, {
      value: Reflect.get(value, key),
      enumerable: Object.prototype.propertyIsEnumerable.call(value, key),
      writable: true,
      configurable: true,
    });
  return output;
};

const ownEntries = (object: Record<PropertyKey, unknown>) =>
  Reflect.ownKeys(object)
    .filter((key) => Object.prototype.propertyIsEnumerable.call(object, key))
    .map((key): [string | symbol, unknown] => [key, object[key]]);
const shapeField = (schema: z.ZodObject, key: PropertyKey) => {
  const field: unknown = Reflect.get(schema.shape, key);
  return field instanceof z.core.$ZodType ? field : undefined;
};

// Transparent wrappers around unknown/any still impose no value constraint on a catchall key.
const unconstrained = (
  schema: z.core.$ZodType,
  seen: ReadonlySet<z.core.$ZodType> = new Set(),
): boolean => {
  if (seen.has(schema) || schema._zod.def.checks?.length) return false;
  const visited = new Set(seen).add(schema);
  if (schema instanceof z.ZodUnknown || schema instanceof z.ZodAny) return true;
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodLazy
  )
    return unconstrained(schema.unwrap(), visited);
  if (schema instanceof z.ZodUnion)
    return schema.options.some((option) => unconstrained(option, visited));
  if (schema instanceof z.ZodIntersection)
    return (
      unconstrained(schema.def.left, visited) &&
      unconstrained(schema.def.right, visited)
    );
  if (schema instanceof z.ZodPipe)
    return (
      unconstrained(schema.in, visited) && unconstrained(schema.out, visited)
    );
  return false;
};

type OccurrenceMap<K, V> = Map<K, Map<unknown, V>>;
type OccurrenceIndex = {
  readonly branches: OccurrenceMap<z.core.$ZodType, Branch | null>;
  readonly selections: OccurrenceMap<z.ZodUnion, z.core.$ZodType | undefined>;
  readonly rejections: OccurrenceMap<z.ZodRecord, ReadonlySet<unknown>>;
  readonly catches: OccurrenceMap<z.ZodCatch, boolean>;
  readonly sets: Map<Set<unknown>, ReadonlyArray<unknown>>;
};

const byInput = <K, V>(occurrences: OccurrenceMap<K, V>, schema: K) => {
  const inputs = occurrences.get(schema) ?? new Map<unknown, V>();
  occurrences.set(schema, inputs);
  return inputs;
};

const indexBranches = (
  branches: ReadonlyArray<Branch> = [],
): OccurrenceIndex => {
  const index: OccurrenceIndex = {
    branches: new Map(),
    selections: new Map(),
    rejections: new Map(),
    catches: new Map(),
    sets: new Map(),
  };
  for (const branch of branches) {
    const schema = branch.kind === "union" ? branch.union : branch.schema;
    const inputs = byInput(index.branches, schema);
    const previous = inputs.get(branch.input);
    if (previous === undefined) inputs.set(branch.input, branch);
    else if (branch.kind === "union" && previous?.schema !== branch.schema)
      inputs.set(branch.input, null);
  }
  return index;
};

const selectedBranch = (
  schema: z.ZodUnion,
  input: unknown,
  index?: OccurrenceIndex,
) => {
  const branch = index?.branches.get(schema)?.get(input);
  if (branch !== undefined) return branch?.schema;
  const selections = index && byInput(index.selections, schema);
  if (selections?.has(input)) return selections.get(input);
  const selected = schema.options.find(
    (option) => z.core.safeParse(option, input).success,
  );
  selections?.set(input, selected);
  return selected;
};

const setItem = (
  input: Set<unknown>,
  position: number,
  index?: OccurrenceIndex,
) => {
  const items = index?.sets.get(input) ?? [...input];
  index?.sets.set(input, items);
  return items[position];
};

const usesCatchFallback = (
  schema: z.ZodCatch,
  input: unknown,
  index?: OccurrenceIndex,
) => {
  const catches = index && byInput(index.catches, schema);
  const fallback =
    catches?.get(input) ?? !z.core.safeParse(schema.unwrap(), input).success;
  catches?.set(input, fallback);
  return fallback;
};

type Ownership = "declared" | "rejected" | "neutral" | "undecidable";
const combineOwnership = (left: Ownership, right: Ownership): Ownership =>
  left === "declared" || right === "declared"
    ? "declared"
    : left === "undecidable" || right === "undecidable"
      ? "undecidable"
      : left === "rejected" || right === "rejected"
        ? "rejected"
        : "neutral";

// Only a rejection with no declaration at this occurrence authorizes a drop.
const ownership = (
  schema: z.core.$ZodType,
  input: unknown,
  path: ReadonlyArray<Step>,
  index: OccurrenceIndex,
  seen: ReadonlySet<z.core.$ZodType> = new Set(),
): Ownership => {
  const [step, ...rest] = path;
  if (!step || seen.has(schema)) return "undecidable";
  const visited = new Set(seen).add(schema);
  const inspect = (nested: z.core.$ZodType) =>
    ownership(nested, input, path, index, visited);
  if (schema instanceof z.ZodIntersection)
    return combineOwnership(
      inspect(schema.def.left),
      inspect(schema.def.right),
    );
  if (schema instanceof z.ZodPipe) {
    const output = index.branches.get(schema)?.get(input);
    return combineOwnership(
      inspect(schema.in),
      ownership(
        schema.out,
        output?.kind === "pipe" ? output.value : input,
        path,
        index,
        visited,
      ),
    );
  }
  if (schema instanceof z.ZodUnion) {
    const option = selectedBranch(schema, input, index);
    return option ? inspect(option) : "undecidable";
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodLazy
  ) {
    // Only actual short circuits make the inner declarations inactive.
    if (
      (input === undefined &&
        (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)) ||
      (input === null && schema instanceof z.ZodNullable) ||
      (schema instanceof z.ZodCatch && usesCatchFallback(schema, input, index))
    )
      return "neutral";
    return inspect(schema.unwrap());
  }
  let nested: z.core.$ZodType | undefined;
  let item: unknown;
  if (
    schema instanceof z.ZodObject &&
    (typeof step.key === "string" ||
      typeof step.key === "number" ||
      typeof step.key === "symbol")
  ) {
    const known = Object.hasOwn(schema.shape, step.key);
    nested = known ? shapeField(schema, step.key) : schema.def.catchall;
    if (!known && typeof step.key === "symbol") return "neutral";
    if (!rest.length) {
      if (known) return "declared";
      if (nested instanceof z.ZodNever) return "rejected";
      return !nested || unconstrained(nested) ? "neutral" : "declared";
    }
    // Rejecting a parent does not describe any of its descendants.
    if (!nested || nested instanceof z.ZodNever) return "neutral";
    item = isPlainObject(input) ? input[step.key] : undefined;
  } else if (
    schema instanceof z.ZodRecord &&
    (typeof step.key === "string" ||
      typeof step.key === "number" ||
      typeof step.key === "symbol")
  ) {
    const accepts = recordKeyAccepts(schema, step.key);
    if (!rest.length)
      return accepts
        ? "declared"
        : recordRejects(schema, input, step.key, index)
          ? "rejected"
          : "neutral";
    if (!accepts) return "neutral";
    nested = schema.valueType;
    item = isPlainObject(input) ? input[step.key] : undefined;
  } else if (
    (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) &&
    step.role === "index" &&
    typeof step.key === "number" &&
    Array.isArray(input)
  ) {
    nested =
      schema instanceof z.ZodArray
        ? schema.element
        : (schema.def.items[step.key] ?? schema.def.rest ?? undefined);
    item = input[step.key];
  } else if (schema instanceof z.ZodMap && input instanceof Map) {
    nested = step.role === "map-key" ? schema.keyType : schema.valueType;
    item = step.role === "map-key" ? step.key : input.get(step.key);
  } else if (
    schema instanceof z.ZodSet &&
    input instanceof Set &&
    step.role === "set"
  ) {
    nested = schema.def.valueType;
    item = setItem(input, step.key, index);
  } else return "neutral";
  return nested && rest.length
    ? ownership(nested, item, rest, index)
    : "neutral";
};

const recordRejects = (
  schema: z.ZodRecord,
  input: unknown,
  key: PropertyKey,
  index: OccurrenceIndex,
) => {
  const rejections = byInput(index.rejections, schema);
  const rejected = rejections.get(input) ?? rootRejections(schema, input);
  rejections.set(input, rejected);
  return rejected.has(key);
};
const recordKeyAccepts = (schema: z.ZodRecord, key: PropertyKey) => {
  const finite = schema.keyType._zod.values;
  if (finite && !schema.def.partial)
    return [...finite].some(
      (value) =>
        (typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "symbol") &&
        (typeof value === "number" ? String(value) : value) === key &&
        z.core.safeParse(schema.keyType, value).success,
    );
  return (
    z.core.safeParse(schema.keyType, key).success ||
    (typeof key === "string" &&
      z.regexes.number.test(key) &&
      z.core.safeParse(schema.keyType, Number(key)).success)
  );
};

// Avoid unnecessary root drops after Zod reconciles an intersection's selected operands.
// This selects the repair candidate; ownership still decides whether each deletion is allowed.
const rootRejections = (
  schema: z.core.$ZodType,
  input: unknown,
  index?: OccurrenceIndex,
  seen: ReadonlySet<z.core.$ZodType> = new Set(),
): ReadonlySet<unknown> => {
  if (seen.has(schema)) return new Set();
  const visited = new Set(seen).add(schema);
  const inspect = (nested: z.core.$ZodType, value = input) =>
    rootRejections(nested, value, index, visited);
  if (schema instanceof z.ZodUnion) {
    const option = selectedBranch(schema, input, index);
    return option ? inspect(option) : new Set();
  }
  if (schema instanceof z.ZodIntersection) {
    const left = inspect(schema.def.left),
      right = inspect(schema.def.right);
    return new Set([...left].filter((key) => right.has(key)));
  }
  if (schema instanceof z.ZodPipe) {
    const output = index?.branches.get(schema)?.get(input);
    return new Set([
      ...inspect(schema.in),
      ...inspect(schema.out, output?.kind === "pipe" ? output.value : input),
    ]);
  }
  const parsed = z.core.safeParse(schema, input);
  if (parsed.success) return new Set();
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodLazy
  )
    return inspect(schema.unwrap());
  return new Set(
    parsed.error.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys" && !issue.path.length
        ? issue.keys
        : issue.code === "invalid_key" &&
            issue.origin === "record" &&
            issue.path.length === 1
          ? [issue.path[0]]
          : [],
    ),
  );
};

type PathNode = {
  terminal: boolean;
  children: Map<unknown, PathNode>;
};

const emptyPath = (): PathNode => ({ terminal: false, children: new Map() });

const addPath = (current: PathNode, keys: Path) => {
  for (const key of keys) {
    const child = current.children.get(key) ?? emptyPath();
    current.children.set(key, child);
    current = child;
  }
  if (current.terminal) return false;
  current.terminal = true;
  return true;
};

const addDropPath = (root: PathNode, steps: ReadonlyArray<Step>) =>
  addPath(
    root,
    steps.flatMap(({ role, key }) => [role, key]),
  );

// Apply agreed deletions to the original input. Merging parsed outputs can change known values.
const prune = (
  input: unknown,
  paths: ReadonlyArray<PathNode>,
  ancestors: ReadonlyMap<unknown, unknown> = new Map(),
): unknown => {
  if (ancestors.has(input)) return ancestors.get(input);
  if (!paths.length) return input;
  const nested = (role: Step["role"], key: unknown) =>
    paths.flatMap((path) => {
      const child = path.children.get(role)?.children.get(key);
      return child ? [child] : [];
    });
  if (input instanceof Map) {
    const output = new Map<unknown, unknown>();
    const active = new Map(ancestors).set(input, output);
    for (const [key, item] of input)
      output.set(
        prune(key, nested("map-key", key), active),
        prune(item, nested("map-value", key), active),
      );
    return output;
  }
  if (input instanceof Set) {
    const output = new Set<unknown>();
    const active = new Map(ancestors).set(input, output);
    [...input].forEach((item, index) =>
      output.add(prune(item, nested("set", index), active)),
    );
    return output;
  }
  if (Array.isArray(input)) {
    const output: unknown[] = [];
    const active = new Map(ancestors).set(input, output);
    input.forEach(
      (item, index) =>
        (output[index] = prune(item, nested("index", index), active)),
    );
    return output;
  }
  const object = objectEntries(input);
  if (!object) return input;
  const output: Record<PropertyKey, unknown> = {};
  const active = new Map(ancestors).set(input, output);
  for (const key of Reflect.ownKeys(object)) {
    const item = object[key];
    const selected = [...nested("field", key), ...nested("entry", key)];
    if (selected.some((path) => path.terminal)) continue;
    Object.defineProperty(output, key, {
      value: prune(item, selected, active),
      enumerable: Object.prototype.propertyIsEnumerable.call(object, key),
      writable: true,
      configurable: true,
    });
  }
  return output;
};

const unchanged = (value: unknown): Copy => ({
  value,
  drops: [],
  branches: [],
  refusals: [],
});

const isUnionChoice = (
  branch: Branch,
): branch is UnionBranch & { readonly hasChoice: true } =>
  branch.kind === "union" && branch.hasChoice;

const rejectsUnionChoice = (
  issues: ReadonlyArray<z.core.$ZodIssue>,
  branches: ReadonlyArray<Branch>,
  depth: number,
) => {
  const paths = emptyPath();
  for (const branch of branches)
    if (isUnionChoice(branch))
      addPath(
        paths,
        branch.steps.slice(depth).map((step) => step.key),
      );
  return issues.every((issue) => {
    if (issue.code === "custom") return true;
    let path = paths;
    for (const key of issue.path) {
      if (path.terminal) return true;
      const child = path.children.get(key);
      if (!child) return false;
      path = child;
    }
    return path.terminal || path.children.size > 0;
  });
};

const hasKnownFieldFailure = (schema: z.core.$ZodType, value: unknown) => {
  const parsed = z.core.safeParse(schema, value);
  return (
    !parsed.success &&
    parsed.error.issues.some(
      (issue) =>
        issue.code !== "unrecognized_keys" &&
        issue.code !== "invalid_union" &&
        issue.code !== "custom" &&
        !(issue.code === "invalid_key" && issue.origin === "record"),
    )
  );
};

const rejectedByOwnCheck = (schema: z.core.$ZodType, value: unknown) => {
  const checked = schema._zod.run({ value, issues: [] }, { async: false });
  if (checked instanceof Promise) throw new z.core.$ZodAsyncError();
  return (
    checked.issues.length > 0 &&
    checked.issues.every(
      (issue) =>
        issue.schema === schema &&
        (!issue.inst ||
          ("check" in issue.inst._zod.def &&
            issue.inst._zod.def.check === "custom")),
    )
  );
};

// Each descent owns a copy. Only a back-edge to an active schema/input pair shares it.
function copyOccurrence(
  schema: z.core.$ZodType,
  input: unknown,
  steps: ReadonlyArray<Step> = [],
  publicPath: ReadonlyArray<string> = [],
  ancestors: ReadonlyArray<Ancestor> = [],
  aliases: ReadonlyArray<z.core.$ZodType> = [],
): Copy {
  const active = ancestors.find(
    (item) => item.schema === schema && item.input === input,
  );
  if (active) return unchanged(active.copy);
  const path = publicPath.join(".") || "$";
  const coupled: RefusedShape = { kind: "coupled-branch", path };
  const applyOwnCheck = (copy: Copy): Copy =>
    schema._zod.def.checks?.some(
      (check) => check._zod.def.check === "custom",
    ) &&
    copy.branches.some(isUnionChoice) &&
    !copy.refusals.length &&
    rejectedByOwnCheck(schema, copy.value)
      ? { ...copy, refusals: [coupled] }
      : copy;
  const walk = (
    child: z.core.$ZodType,
    raw = input,
    owners: ReadonlyArray<z.core.$ZodType> = [],
  ) => copyOccurrence(child, raw, steps, publicPath, ancestors, owners);

  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodLazy
  ) {
    // An accepting modifier may have short-circuited without entering its child.
    return z.core.safeParse(schema, input).success
      ? unchanged(input)
      : applyOwnCheck(walk(schema.unwrap(), input, [...aliases, schema]));
  }
  if (schema instanceof z.ZodUnion) {
    if (z.core.safeParse(schema, input).success) return unchanged(input);
    const refusals: RefusedShape[] = [];
    let accepted = 0;
    const localCandidate = (option: z.core.$ZodType) => {
      const candidate = walk(option, input, [...aliases, schema]);
      refusals.push(...candidate.refusals);
      return z.core.safeParse(option, candidate.value).success
        ? candidate
        : undefined;
    };
    for (const [index, option] of schema.options.entries()) {
      const earlierRefusalCount = refusals.length;
      const candidate = localCandidate(option);
      if (!candidate) continue;
      accepted++;
      if (z.core.safeParse(schema, candidate.value).success) {
        const keptRefusals = refusals.filter(
          ({ kind }, position) =>
            position >= earlierRefusalCount || kind === "coupled-branch",
        );
        const hasChoice =
          accepted > 1 || schema.options.slice(index + 1).some(localCandidate);
        return {
          ...candidate,
          refusals: keptRefusals,
          branches: [
            ...candidate.branches,
            {
              kind: "union",
              path,
              steps,
              union: schema,
              input,
              schema: option,
              hasChoice,
            },
          ],
        };
      }
      if (candidate.branches.some(isUnionChoice)) refusals.push(coupled);
    }
    return { ...unchanged(input), refusals };
  }
  if (
    schema instanceof z.ZodPipe &&
    (schema instanceof z.ZodCodec || transformingInput(schema.in))
  ) {
    if (z.core.safeParse(schema, input).success) return unchanged(input);
    // These candidates are probes for a refusal. Their drops cannot authorize a retry.
    const hasDrops = (child: z.core.$ZodType, raw = input) => {
      const candidate = walk(child, raw, aliases);
      return candidate.drops.length || candidate.refusals.length;
    };
    const refused = (): Copy => ({
      ...unchanged(input),
      refusals: [
        {
          kind: schema instanceof z.ZodCodec ? "codec" : "transforming-pipe",
          path,
        },
      ],
    });
    if (hasDrops(schema.in) || hasDrops(schema.out)) return refused();
    const parsed = z.core.safeParse(schema.in, input);
    if (parsed.success) {
      const output =
        schema instanceof z.ZodCodec
          ? schema.def.transform(parsed.data, {
              value: parsed.data,
              issues: [],
            })
          : parsed.data;
      if (
        !(output instanceof Promise) &&
        output !== input &&
        hasDrops(schema.out, output)
      )
        return refused();
    }
    return unchanged(input);
  }
  if (schema instanceof z.ZodPipe || schema instanceof z.ZodIntersection) {
    if (z.core.safeParse(schema, input).success) return unchanged(input);
    const pipe = schema instanceof z.ZodPipe;
    const leftSchema = pipe ? schema.in : schema.def.left;
    const rightSchema = pipe ? schema.out : schema.def.right;
    const left = walk(leftSchema);
    const parsed = pipe ? z.core.safeParse(leftSchema, left.value) : undefined;
    const right = !parsed
      ? walk(rightSchema)
      : parsed.success
        ? walk(rightSchema, parsed.data)
        : unchanged(input);
    const branches = [...left.branches, ...right.branches];
    if (pipe && parsed?.success) {
      branches.push({ kind: "pipe", schema, input, value: parsed.data });
    }
    const index = indexBranches(branches);
    const proposed = [...left.drops, ...right.drops];
    const refusals = [...left.refusals, ...right.refusals];
    const rejected = pipe ? undefined : rootRejections(schema, input, index);
    const paths = emptyPath();
    const drops = proposed.filter((drop) => {
      const relative = drop.steps.slice(steps.length);
      refusals.push(...refusalsAt(schema, input, relative, index, publicPath));
      return (
        (relative.length !== 1 ||
          !rejected ||
          rejected.has(relative[0]?.key)) &&
        ownership(schema, input, relative, index) === "rejected" &&
        addDropPath(paths, relative)
      );
    });
    const value = drops.length ? prune(input, [paths]) : input;
    const copy = { value, drops, branches, refusals };
    if (
      !refusals.length &&
      branches.some(isUnionChoice) &&
      (!pipe || parsed?.success)
    ) {
      const checked = z.core.safeParse(schema, value);
      if (
        !checked.success &&
        rejectsUnionChoice(checked.error.issues, branches, steps.length) &&
        (pipe ||
          (!hasKnownFieldFailure(leftSchema, left.value) &&
            !hasKnownFieldFailure(rightSchema, right.value)))
      )
        refusals.push(coupled);
    }
    return applyOwnCheck(copy);
  }
  let value: unknown = input;
  const drops: Drop[] = [];
  const children: Child[] = [];
  let finish = () => {};
  const child = (
    nested: z.core.$ZodType,
    item: unknown,
    step: Step,
    publicStep: string,
    put: Child["put"],
  ) => children.push({ schema: nested, input: item, step, publicStep, put });
  if (schema instanceof z.ZodObject && isPlainObject(input)) {
    const object = input;
    const output: Record<PropertyKey, unknown> = {};
    value = output;
    const entries = new Map(ownEntries(object));
    for (const key of Reflect.ownKeys(schema.shape))
      if (Object.hasOwn(object, key)) entries.set(key, object[key]);
    for (const [key, item] of entries) {
      const known = Object.hasOwn(schema.shape, key);
      const nested = known
        ? shapeField(schema, key)
        : typeof key === "symbol"
          ? undefined
          : schema.def.catchall;
      if (!known && nested instanceof z.ZodNever) {
        drops.push({
          steps: [...steps, { role: "field", key }],
          notice: [
            ...publicPath,
            typeof key === "symbol" ? "[field]" : fieldPath([key]),
          ].join("."),
        });
      } else {
        Object.defineProperty(output, key, {
          value: item,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        if (nested)
          child(
            nested,
            item,
            { role: known ? "field" : "entry", key },
            known
              ? typeof key === "symbol"
                ? "[field]"
                : fieldPath([key])
              : "[entry]",
            (copy) => {
              output[key] = copy;
            },
          );
      }
    }
  } else if (
    (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) &&
    Array.isArray(input)
  ) {
    const output = [...input];
    value = output;
    input.forEach((item, index) => {
      const nested =
        schema instanceof z.ZodArray
          ? schema.element
          : (schema.def.items[index] ?? schema.def.rest);
      if (nested)
        child(nested, item, { role: "index", key: index }, "[]", (copy) => {
          output[index] = copy;
        });
    });
  } else if (schema instanceof z.ZodRecord && isPlainObject(input)) {
    const output = objectEntries(input)!;
    value = output;
    const parsed = schema.safeParse(input);
    const rejected = new Set<PropertyKey>(
      parsed.success
        ? []
        : parsed.error.issues.flatMap((issue) =>
            issue.code === "unrecognized_keys" && issue.path.length === 0
              ? issue.keys
              : [],
          ),
    );
    const entries = new Map(ownEntries(output));
    if (schema.keyType._zod.values && !schema.def.partial)
      for (const key of Reflect.ownKeys(output))
        if (recordKeyAccepts(schema, key)) entries.set(key, output[key]);
    for (const [key, item] of entries) {
      if (rejected.has(key)) {
        delete output[key];
        drops.push({
          steps: [...steps, { role: "entry", key }],
          notice: [...publicPath, "[entry]"].join("."),
        });
      } else if (recordKeyAccepts(schema, key))
        child(
          schema.valueType,
          item,
          { role: "entry", key },
          "[entry]",
          (copy) => {
            output[key] = copy;
          },
        );
    }
    // Record keys are kept verbatim. The root parse retains finite-key and key-refinement checks.
  } else if (schema instanceof z.ZodMap && input instanceof Map) {
    const output = new Map<unknown, unknown>();
    value = output;
    const entries = [...input].map(([key, item]) => ({ key, item }));
    [...input].forEach(([key, item], index) => {
      const entry = entries[index]!;
      child(
        schema.keyType,
        key,
        { role: "map-key", key },
        "[entry]",
        (copy) => {
          entry.key = copy;
        },
      );
      child(
        schema.valueType,
        item,
        { role: "map-value", key },
        "[entry]",
        (copy) => {
          entry.item = copy;
        },
      );
    });
    finish = () => {
      output.clear();
      for (const entry of entries) output.set(entry.key, entry.item);
    };
  } else if (schema instanceof z.ZodSet && input instanceof Set) {
    const output = new Set<unknown>();
    const items = [...input];
    value = output;
    items.forEach((item, index) =>
      child(
        schema.def.valueType,
        item,
        { role: "set", key: index },
        "[entry]",
        (copy) => {
          items[index] = copy;
        },
      ),
    );
    finish = () => {
      output.clear();
      for (const item of items) output.add(item);
    };
  }
  const nestedAncestors =
    value === input
      ? ancestors
      : [
          ...ancestors,
          ...[schema, ...aliases].map((owner) => ({
            schema: owner,
            input,
            copy: value,
          })),
        ];
  const branches: Branch[] = [];
  const refusals: RefusedShape[] = [];
  for (const next of children) {
    const candidate = copyOccurrence(
      next.schema,
      next.input,
      [...steps, next.step],
      [...publicPath, next.publicStep],
      nestedAncestors,
    );
    next.put(candidate.value);
    for (const drop of candidate.drops) drops.push(drop);
    for (const branch of candidate.branches) branches.push(branch);
    for (const refusal of candidate.refusals) refusals.push(refusal);
  }
  finish();
  return applyOwnCheck({ value, drops, branches, refusals });
}

export const compatibilityNotice = (paths: ReadonlyArray<string>) => {
  const shown = paths
    .slice(0, 8)
    .map((path) => (path.length > 100 ? `${path.slice(0, 100)}...` : path));
  return `neuve: compatibility mode; this build read fields a newer build added (${shown.join(", ")}${paths.length > 8 ? ", ..." : ""}) and left them to that build; projection rebuilds requiring those fields are left to that build`;
};

// Compare object declarations with the final parsed view, including successful strip parses.
// Public paths use schema roles, so record, Map and Set keys never enter diagnostics.
const strippedKeys = (
  schema: z.core.$ZodType,
  input: unknown,
  output: unknown,
  steps: ReadonlyArray<Step> = [],
  publicPath: ReadonlyArray<string> = [],
  active: ReadonlyArray<{ schema: z.core.$ZodType; input: unknown }> = [],
): ReadonlyArray<Drop> => {
  if (active.some((item) => item.schema === schema && item.input === input))
    return [];
  const ancestors = [...active, { schema, input }];
  const walk = (
    child: z.core.$ZodType,
    raw = input,
    parsed = output,
    step?: Step,
    name?: string,
  ) =>
    strippedKeys(
      child,
      raw,
      parsed,
      step ? [...steps, step] : steps,
      name ? [...publicPath, name] : publicPath,
      ancestors,
    );
  if (schema instanceof z.ZodIntersection) {
    const drops = [...walk(schema.def.left), ...walk(schema.def.right)];
    const index = indexBranches();
    return drops.filter(
      (drop) =>
        ownership(schema, input, drop.steps.slice(steps.length), index) !==
        "declared",
    );
  }
  if (schema instanceof z.ZodUnion) {
    const selected = schema.options.find(
      (option) => z.core.safeParse(option, input).success,
    );
    return selected ? walk(selected) : [];
  }
  if (schema instanceof z.ZodTransform) return [];
  if (schema instanceof z.ZodCodec) {
    const parsed = z.core.safeParse(schema.in, input);
    return parsed.success ? walk(schema.in, input, parsed.data) : [];
  }
  if (schema instanceof z.ZodPipe) {
    const parsed = z.core.safeParse(schema.in, input);
    return parsed.success
      ? [
          ...walk(schema.in, input, parsed.data),
          ...(transformingInput(schema.in)
            ? []
            : walk(schema.out, parsed.data, output)),
        ]
      : [];
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodLazy
  ) {
    if (
      (input === undefined &&
        (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault)) ||
      (input === null && schema instanceof z.ZodNullable) ||
      (schema instanceof z.ZodCatch &&
        !z.core.safeParse(schema.unwrap(), input).success)
    )
      return [];
    return walk(schema.unwrap());
  }
  const raw = objectEntries(input),
    parsed = objectEntries(output);
  if (schema instanceof z.ZodObject && raw && parsed) {
    return ownEntries(raw).flatMap(([key, value]) => {
      const known = Object.hasOwn(schema.shape, key);
      const name = known
        ? typeof key === "symbol"
          ? "[field]"
          : fieldPath([key])
        : "[entry]";
      if (
        !known &&
        typeof key === "string" &&
        (!schema.def.catchall || schema.def.catchall instanceof z.ZodNever) &&
        !Object.hasOwn(parsed, key)
      )
        return [
          {
            steps: [...steps, { role: "field" as const, key }],
            notice: [...publicPath, fieldPath([key])].join("."),
          },
        ];
      const nested = known ? shapeField(schema, key) : schema.def.catchall;
      return nested && Object.hasOwn(parsed, key)
        ? walk(
            nested,
            value,
            parsed[key],
            { role: known ? "field" : "entry", key },
            name,
          )
        : [];
    });
  }
  if (
    (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) &&
    Array.isArray(input) &&
    Array.isArray(output)
  )
    return input.flatMap((value, key) => {
      const nested =
        schema instanceof z.ZodArray
          ? schema.element
          : (schema.def.items[key] ?? schema.def.rest);
      return nested && key in output
        ? walk(nested, value, output[key], { role: "index", key }, "[]")
        : [];
    });
  if (schema instanceof z.ZodRecord && raw && parsed)
    return ownEntries(raw).flatMap(([key, value]) =>
      recordKeyAccepts(schema, key) && Object.hasOwn(parsed, key)
        ? walk(
            schema.valueType,
            value,
            parsed[key],
            { role: "entry", key },
            "[entry]",
          )
        : [],
    );
  if (
    schema instanceof z.ZodMap &&
    input instanceof Map &&
    output instanceof Map
  ) {
    const entries = [...output];
    return [...input].flatMap(([key, value], index) => {
      const parsed = entries[index];
      return parsed
        ? [
            ...walk(
              schema.keyType,
              key,
              parsed[0],
              { role: "map-key", key },
              "[entry]",
            ),
            ...walk(
              schema.valueType,
              value,
              parsed[1],
              { role: "map-value", key },
              "[entry]",
            ),
          ]
        : [];
    });
  }
  if (
    schema instanceof z.ZodSet &&
    input instanceof Set &&
    output instanceof Set
  ) {
    const items = [...output];
    return [...input].flatMap((value, key) =>
      walk(
        schema.def.valueType,
        value,
        items[key],
        { role: "set", key },
        "[entry]",
      ),
    );
  }
  return [];
};

const directParses = new WeakMap<z.core.$ZodType, boolean>();
const parsesDirectly = (root: z.core.$ZodType): boolean => {
  const cached = directParses.get(root);
  if (cached !== undefined) return cached;
  const seen = new Set<z.core.$ZodType>();
  const visit = (schema: z.core.$ZodType): boolean => {
    if (seen.has(schema)) return true;
    seen.add(schema);
    return schema._zod.def.type !== "pipe" && schemaEdges(schema).every(visit);
  };
  let direct = false;
  try {
    direct = visit(root);
  } catch {
    // Unclassified schemas keep the schema walk.
  }
  directParses.set(root, direct);
  return direct;
};

const keysSurvive = (input: unknown, output: unknown, depth = 0): boolean => {
  if (input === null || typeof input !== "object")
    return typeof input !== "function" && Object.is(input, output);
  if (depth === 64 || output === null || typeof output !== "object")
    return false;
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.getPrototypeOf(output)) return false;
  if (Array.isArray(input) || Array.isArray(output)) {
    if (
      prototype !== Array.prototype ||
      !Array.isArray(input) ||
      !Array.isArray(output)
    )
      return false;
  } else if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(input).every((key) => {
    const before = Object.getOwnPropertyDescriptor(input, key);
    const after = Object.getOwnPropertyDescriptor(output, key);
    return (
      before !== undefined &&
      "value" in before &&
      after !== undefined &&
      "value" in after &&
      keysSurvive(before.value, after.value, depth + 1)
    );
  });
};

const noteDivergence = (
  branches: ReadonlyArray<Branch>,
  refusals: RefusedShape[],
) => {
  const aliases = new Map<z.ZodUnion, Map<object, UnionBranch[]>>();
  for (const branch of branches) {
    if (
      branch.kind !== "union" ||
      typeof branch.input !== "object" ||
      branch.input === null
    )
      continue;
    const inputs =
      aliases.get(branch.union) ?? new Map<object, UnionBranch[]>();
    aliases.set(branch.union, inputs);
    const occurrences = inputs.get(branch.input) ?? [];
    inputs.set(branch.input, occurrences);
    occurrences.push(branch);
  }
  for (const inputs of aliases.values())
    for (const occurrences of inputs.values()) {
      const first = occurrences[0]!;
      const other = occurrences.find(
        (branch) => branch.schema !== first.schema,
      );
      if (!other) continue;
      for (const branch of occurrences) {
        const differing = branch.schema === first.schema ? other : first;
        if (
          differing.steps.length !== branch.steps.length ||
          differing.steps.some(
            (step, index) =>
              step.role !== branch.steps[index]?.role ||
              !sameStep(step.key, branch.steps[index]?.key),
          )
        )
          refusals.push({ kind: "diverging-alias", path: branch.path });
      }
    }
};

// Check the copy walk's occurrence path against every schema that applies there.
// Siblings can propose a drop even when a refused shape parsed successfully by itself.
const refusalsAt = (
  schema: z.core.$ZodType,
  input: unknown,
  path: ReadonlyArray<Step>,
  index: OccurrenceIndex,
  publicPath: ReadonlyArray<string> = [],
  seen: ReadonlySet<z.core.$ZodType> = new Set(),
): ReadonlyArray<RefusedShape> => {
  if (seen.has(schema)) return [];
  const visited = new Set(seen).add(schema);
  const inspect = (child: z.core.$ZodType) =>
    refusalsAt(child, input, path, index, publicPath, visited);
  if (
    schema instanceof z.ZodPipe &&
    (schema instanceof z.ZodCodec || transformingInput(schema.in))
  )
    return [
      {
        kind: schema instanceof z.ZodCodec ? "codec" : "transforming-pipe",
        path: publicPath.join(".") || "$",
      },
    ];
  if (schema instanceof z.ZodIntersection)
    return [...inspect(schema.def.left), ...inspect(schema.def.right)];
  if (schema instanceof z.ZodPipe)
    return [...inspect(schema.in), ...inspect(schema.out)];
  if (schema instanceof z.ZodUnion) {
    const option = selectedBranch(schema, input, index);
    return option ? inspect(option) : [];
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodCatch ||
    schema instanceof z.ZodReadonly ||
    schema instanceof z.ZodNonOptional ||
    schema instanceof z.ZodLazy
  )
    return inspect(schema.unwrap());
  const [step, ...rest] = path;
  if (!step) return [];
  let child: z.core.$ZodType | undefined;
  let value: unknown;
  let name: string;
  if (
    schema instanceof z.ZodObject &&
    (typeof step.key === "string" ||
      typeof step.key === "number" ||
      typeof step.key === "symbol")
  ) {
    const known = Object.hasOwn(schema.shape, step.key);
    child = known ? shapeField(schema, step.key) : schema.def.catchall;
    value = isPlainObject(input) ? input[step.key] : undefined;
    name = known
      ? typeof step.key === "symbol"
        ? "[field]"
        : fieldPath([step.key])
      : "[entry]";
  } else if (
    schema instanceof z.ZodRecord &&
    (typeof step.key === "string" ||
      typeof step.key === "number" ||
      typeof step.key === "symbol")
  ) {
    child = recordKeyAccepts(schema, step.key) ? schema.valueType : undefined;
    value = isPlainObject(input) ? input[step.key] : undefined;
    name = "[entry]";
  } else if (
    (schema instanceof z.ZodArray || schema instanceof z.ZodTuple) &&
    step.role === "index" &&
    typeof step.key === "number" &&
    Array.isArray(input)
  ) {
    child =
      schema instanceof z.ZodArray
        ? schema.element
        : (schema.def.items[step.key] ?? schema.def.rest ?? undefined);
    value = input[step.key];
    name = "[]";
  } else if (
    schema instanceof z.ZodMap &&
    input instanceof Map &&
    (step.role === "map-key" || step.role === "map-value")
  ) {
    child = step.role === "map-key" ? schema.keyType : schema.valueType;
    value = step.role === "map-key" ? step.key : input.get(step.key);
    name = "[entry]";
  } else if (
    schema instanceof z.ZodSet &&
    input instanceof Set &&
    step.role === "set"
  ) {
    child = schema.def.valueType;
    value = setItem(input, step.key, index);
    name = "[entry]";
  } else return [];
  return child
    ? refusalsAt(child, value, rest, index, [...publicPath, name])
    : [];
};

/** Strict input schemas stay strict. Only unknown keys in a successful branch may be discarded. */
export const readCompatible = <T>(
  schema: z.ZodType<T>,
  input: unknown,
  options: ReadOptions = {},
) => {
  const strict = schema.safeParse(input);
  const result = (
    parsed: { success: true; data: T },
    drops: ReadonlyArray<Drop>,
  ) => {
    const paths = emptyPath();
    drops = drops.filter((drop) => addDropPath(paths, drop.steps));
    const droppedKeys = [...new Set(drops.map((drop) => drop.notice))];
    if (droppedKeys.length && options.notice !== false)
      sayOnce("compatible-read", compatibilityNotice(droppedKeys), (line) =>
        process.stderr.write(`${line}\n`),
      );
    return {
      ...parsed,
      droppedKeys,
      droppedPaths: drops.map((drop) => drop.steps.map((step) => step.key)),
      occurrences: drops,
    };
  };
  if (strict.success)
    return result(
      strict,
      // A surviving key cannot be a drop. Pipes and codecs can restore a key lost in an inner parse.
      parsesDirectly(schema) && keysSurvive(input, strict.data)
        ? []
        : strippedKeys(schema, input, strict.data),
    );
  const copy = copyOccurrence(schema, input);
  const refusals = [...copy.refusals];
  if (copy.drops.length) {
    const conflicts: RefusedShape[] = [];
    noteDivergence(copy.branches, conflicts);
    if (refusals.some((refusal) => refusal.kind !== "coupled-branch")) {
      const index = indexBranches(copy.branches);
      for (const drop of copy.drops)
        conflicts.push(...refusalsAt(schema, input, drop.steps, index));
    }
    refusals.push(...conflicts);
    if (
      !conflicts.length &&
      !refusals.some(({ kind }) => kind === "coupled-branch")
    ) {
      const parsed = schema.safeParse(copy.value);
      if (parsed.success)
        return result(parsed, [
          ...copy.drops,
          ...(parsesDirectly(schema) && keysSurvive(copy.value, parsed.data)
            ? []
            : strippedKeys(schema, copy.value, parsed.data)),
        ]);
    }
  }
  const unique = [
    ...new Map(
      refusals.map((refusal) => [`${refusal.kind}:${refusal.path}`, refusal]),
    ).values(),
  ];
  for (const refusal of unique) captureRefusal(refusal, options);
  return unique.length
    ? {
        ...strict,
        refusals: unique,
        error: new z.ZodError([
          ...strict.error.issues,
          ...unique.map((refusal) => ({
            code: "custom" as const,
            path: [],
            message: `Corrupt record: additive retry refused ${refusal.kind} at ${refusal.path}`,
          })),
        ]),
      }
    : strict;
};

export interface ReadOptions {
  readonly notice?: boolean;
  readonly source?: string;
  readonly readingBuild?: string;
  readonly writingBuild?: string;
}

export const safeRead = <T>(
  schema: z.ZodType<T>,
  input: unknown,
  options: ReadOptions = {},
) => {
  const read = readCompatible(schema, input, options);
  if (!read.success) return read;
  const { occurrences: _, ...result } = read;
  return result;
};

import { z, type JSONType } from "zod";

/** A recorded change at ["source"] or ["state", key, ...], with the values before and after. */
export type PanelOp = { path: string[]; was?: JSONType; now?: JSONType };

/** Set or remove a value, optionally only if it still matches the expected value. */
export function requestedOpsSchema() {
	return z.array(z.strictObject({
		path: z.array(z.string()), now: z.json().optional(),
		if: z.strictObject({ value: z.json().optional() }).optional(),
	}));
}
export type RequestedOp = z.infer<ReturnType<typeof requestedOpsSchema>>[number];

/** Operations to apply, or the recorded change to take back. */
export type RequestedChange = { ops?: RequestedOp[]; undoes?: string };

export type PanelChange = {
	id: string;
	by: string;
	at: number;
	text: string;
	ops: PanelOp[];
	undoes?: string;
	keptBy?: string;
};

export type Suggestion = Pick<PanelChange, "id" | "by" | "at" | "text"> & { ops: RequestedOp[] };

export type Panel = {
	id: string;
	title: string;
	chat: number;
	call: string;
	made: { by: string; at: number };
	source: string;
	state: Record<string, JSONType>;
	changes: PanelChange[];
	suggestion?: Suggestion;
};

/** Recorded interface changes, including undos, oldest first. */
export function interfaceChanges({ changes }: Panel) {
	return changes.filter(change => change.ops.some(({ path }) => path[0] === "source"));
}

/** Compare JSON values by content, ignoring object key order. */
export function equal(a: JSONType | undefined, b: JSONType | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => equal(value, b[i]));
	if (Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

type Value = RequestedOp["now"];
export const isRecord = (value: Value): value is Panel["state"] =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function field(record: Panel["state"], key: string) {
	return Object.hasOwn(record, key) ? record[key] : undefined;
}

function replacement(path: string[], was: Value, now: Value): PanelOp {
	return { path, ...(was === undefined ? {} : { was }), ...(now === undefined ? {} : { now }) };
}

function changedFields(was: Value, now: Value, path: string[]): PanelOp[] {
	if (was === now) return [];
	if (isRecord(was) && isRecord(now)) {
		return Object.keys({ ...was, ...now }).flatMap(key => changedFields(field(was, key), field(now, key), [...path, key]));
	}
	return equal(was, now) ? [] : [replacement(path, was, now)];
}

/** Turn one set of canvas values into another only where each field still matches its old value. */
export function difference(from: Value, to: Value): RequestedOp[] {
	return changedFields(from, to, []).map(({ was, ...op }) => ({ ...op, if: was === undefined ? {} : { value: was } }));
}

/** Extend paths relative to the canvas values to start at the canvas. */
export function stateOps(ops: RequestedOp[]) {
	return ops.map(op => ({ ...op, path: ["state", ...op.path] }));
}

/** Apply interface and value changes in order, sharing untouched branches and recording each replacement. */
export function applyOps({ source, state }: Pick<Panel, "source" | "state">, requested: RequestedOp[]) {
	let root = { source, state };
	const ops: PanelOp[] = [];
	for (const { path, now, if: expected } of requested) {
		if (path.length < 2) {
			if (path[0] !== "source") throw new Error(`Invalid canvas path: ${JSON.stringify(path)}`);
			if (typeof now !== "string") throw new Error("Canvas source must be text.");
		}
		function apply(parent: JSONType | undefined, depth: number): Panel["state"] | undefined {
			const key = path[depth]!;
			if (!isRecord(parent)) {
				if (expected) return;
				throw new Error(`Invalid canvas path: ${JSON.stringify(path)}`);
			}
			const was = field(parent, key);
			if (depth + 1 < path.length) {
				const child = apply(was, depth + 1);
				return child && { ...parent, [key]: child };
			}
			if (expected && !equal(was, expected.value)) return;
			ops.push(replacement(path, was, now));
			if (now !== undefined) return { ...parent, [key]: now };
			const copy = { ...parent };
			delete copy[key];
			return copy;
		}
		root = (apply(root, 0) ?? root) as typeof root;
	}
	return { ...root, ops };
}

/** Restore each replaced value in reverse order while it still matches what the change left. */
export function inverse(change: PanelChange): RequestedOp[] {
	return change.ops.toReversed().map(({ path, was, now }) => ({
		path,
		...(was === undefined ? {} : { now: was }),
		if: now === undefined ? {} : { value: now },
	}));
}

/** An undo cancels only the paths it restored. Keep each original write that still stands. */
function standing(changes: PanelChange[]) {
	const undone = new Map<string, PanelOp[]>();
	const active = new Set<PanelOp>();
	const taken = new Map<string, PanelChange>();
	for (const change of changes.toReversed()) {
		const { id, undoes, ops } = change;
		const cancelled = undone.get(id);
		for (const op of ops) {
			if (cancelled?.some(undo => equal(undo.path, op.path))) continue;
			if (cancelled) taken.delete(id);
			if (undoes === undefined) {
				active.add(op);
				continue;
			}
			const restored = undone.get(undoes);
			if (restored) restored.push(op);
			else {
				undone.set(undoes, [op]);
				taken.set(undoes, change);
			}
		}
	}
	return { active, taken, undone };
}

/** A change is fully taken back only if no path still stands. The last effective undo gets credit. */
export function takenBack(changes: PanelChange[]): Map<string, PanelChange> {
	return standing(changes).taken;
}

function overlaps(path: string[], other: string[]) {
	return path.every((key, i) => i >= other.length || key === other[i]);
}

/** Apply an edit or Undo. An applied write to any suggested value drops the suggestion. */
export function applyChange(panel: Panel, { ops, undoes }: RequestedChange) {
	const next = undoes === undefined ? applyOps(panel, ops ?? []) : undoChange(panel, undoes);
	const { suggestion } = panel;
	const covered = suggestion?.ops.some(({ path }) => next.ops.some(op => overlaps(path, op.path)));
	if (undoes === undefined && next.ops.length > 1) {
		// When a change writes a record and a field inside it, a later edit can block just one field.
		next.ops = next.ops.flatMap(op => {
			const { path, was, now } = op;
			if (!isRecord(was) || !isRecord(now)) return op;
			const nested = next.ops.some(other => other.path.length > path.length && overlaps(path, other.path));
			return nested ? changedFields(was, now, path) : op;
		});
	}
	return { ...next, suggestion: covered ? undefined : suggestion };
}

function undoChange(panel: Panel, undoes: string) {
	const index = panel.changes.findIndex(change => change.id === undoes);
	if (index < 0) return applyOps(panel, []);
	const change = panel.changes[index]!;
	const restore = inverse(change);
	if (index === panel.changes.length - 1) return applyOps(panel, restore);

	const { active, undone } = standing(panel.changes);
	const restored = undone.get(undoes);
	// A later Redo can refer to an earlier Undo. Compare the same recorded writes at both points.
	const then = standing(panel.changes.slice(0, index + 1)).active;
	const changed = active.symmetricDifference(then);
	// A partial Redo reactivates the original writes. Only other writes can block it.
	const original = change.undoes === undefined ? change : panel.changes.find(item => item.id === change.undoes);
	for (const op of original?.ops ?? []) changed.delete(op);
	const later = [...changed];
	return applyOps(panel, restore.filter(({ path }) =>
		!restored?.some(undo => equal(undo.path, path)) &&
		!later.some(({ path: other }) => overlaps(path, other)),
	));
}

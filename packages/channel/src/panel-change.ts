export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A recorded change at ["source"] or ["state", key, ...], with the values before and after. */
export type PanelOp = { path: string[]; was?: Json; now?: Json };

/** Set or remove a value, optionally only if it still matches the expected value. */
export type RequestedOp = { path: string[]; now?: Json; if?: { value?: Json } };

/** Operations to apply, or the recorded change to take back. */
export type RequestedChange = { ops?: RequestedOp[]; undoes?: string };

export type PanelChange = {
	id: string;
	by: string;
	at: number;
	text: string;
	ops: PanelOp[];
	undoes?: string;
};

export type Panel = {
	id: string;
	title: string;
	chat: number;
	call: string;
	made: { by: string; at: number };
	source: string;
	state: Record<string, Json>;
	changes: PanelChange[];
};

/** The last recorded interface change, or the canvas itself before the first edit. */
export function interfaceVersion({ id, changes }: Panel) {
	return changes.findLast(change => change.ops.some(({ path }) => path[0] === "source"))?.id ?? id;
}

function equal(a: Json | undefined, b: Json | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((value, i) => equal(value, b[i]));
	if (Array.isArray(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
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
		if (path.length < 2 && path[0] !== "source") {
			throw new Error(`Invalid canvas path: ${JSON.stringify(path)}`);
		}
		function apply(parent: Json | undefined, depth: number): Panel["state"] | undefined {
			const key = path[depth]!;
			if (!parent || typeof parent !== "object" || Array.isArray(parent)) {
				if (expected) return;
				throw new Error(`Invalid canvas path: ${JSON.stringify(path)}`);
			}
			const was = Object.hasOwn(parent, key) ? parent[key] : undefined;
			if (depth + 1 < path.length) {
				const child = apply(was, depth + 1);
				return child && { ...parent, [key]: child };
			}
			if (expected && !equal(was, expected.value)) return;
			ops.push({ path, ...(was === undefined ? {} : { was }), ...(now === undefined ? {} : { now }) });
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

/** Apply the requested operations or undo a recorded change. A missing change applies nothing. */
export function applyChange(panel: Panel, { ops, undoes }: RequestedChange) {
	if (undoes === undefined) return applyOps(panel, ops ?? []);
	const change = panel.changes.find(change => change.id === undoes);
	return applyOps(panel, change ? inverse(change) : []);
}

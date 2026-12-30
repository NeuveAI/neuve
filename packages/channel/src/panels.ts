import { Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import type { JSONType } from "zod";
import { applyChange, applyOps, difference, interfaceChanges, isRecord, stateOps, type Panel } from "./panel-change";
import { CANVAS_MOVED_ON, CANVAS_TOOL, ChannelRefusal, type Request } from "./protocol";
import { isAgent } from "./room";

declare const crypto: { randomUUID(): string };

export type PanelsState = { panels: Record<string, Panel> };
export const PanelsDoc = defineDoc<PanelsState>({
	kind: "neuve.panels",
	version: 1,
	scope: "session",
	initial: () => ({ panels: {} }),
});

/** Limit recent interface changes to keep the words small beside the source. */
const MAX_INTERFACE_CHANGES = 10;

export const unknownCanvas = "Unknown canvas in this channel.";

/** Return the canvas in this transaction, or undefined if the channel has no such canvas. */
export async function findPanel(tx: Tx, id: string) {
	const { panels } = await tx.doc(PanelsDoc);
	return Object.hasOwn(panels, id) ? panels[id] : undefined;
}

type Change = Pick<Extract<Request, { op: "panel-change" }>, "text" | "ops" | "undoes" | "settles">;

/** Record an edit, Undo, Keep or Put back. Return false when nothing was recorded. */
export function changePanel(panel: Panel | undefined, by: string, id: string, request: Change) {
	if (!panel) throw new Error(unknownCanvas);
	const { text, undoes, settles } = request;
	const suggestion = settles && panel.suggestion;
	if (settles) {
		if (isAgent(by)) throw new ChannelRefusal("person_required", "Only a person can keep or put back a suggestion.");
		if (suggestion?.id !== settles.suggestion) return false;
	}
	if (undoes !== undefined) {
		const target = panel.changes.find(change => change.id === undoes);
		const owner = target?.keptBy ?? target?.by;
		if (owner === undefined || (owner !== by && !isAgent(owner))) return false;
	}
	const kept = settles?.keep ? suggestion : undefined;
	const putBack = settles?.keep === false ? suggestion : undefined;
	const applied = applyChange(panel, kept ?? request);
	if (!putBack && !applied.ops.length) return false;
	panel.changes.push({
		id, by: kept?.by ?? by, at: Date.now(),
		text: putBack ? `Put back “${putBack.text}”` : kept?.text ?? text,
		ops: applied.ops, ...(kept && { keptBy: by }), ...(undoes === undefined ? {} : { undoes }),
	});
	panel.source = applied.source;
	panel.state = applied.state;
	if (settles || !applied.suggestion) delete panel.suggestion;
	return true;
}

function hasList(value: JSONType | undefined): boolean {
	return Array.isArray(value) || (isRecord(value) && Object.values(value).some(hasList));
}

const parameters = Type.Object({
	id: Type.Optional(Type.String({ description: "Canvas id." })),
	version: Type.Optional(Type.String({ description: "Version of the interface you edited." })),
	title: Type.Optional(Type.String({ description: "Short tab name." })),
	source: Type.Optional(Type.String({ description: "JS module. No JSX or imports. `export default ({ React, atom, useAtom, Button, Input, Segmented, Slider, Switch }) => function Canvas({ state, change, preview, start }) { const h = React.createElement; const size = now => [{ path: ['size'], now }]; return h(Slider, { label: 'Cache size', 'data-part': 'cache size', value: state.size, max: 64, format: v => v + ' GB', onValueChange: v => preview(size(v)), onValueCommit: v => change('Set the cache size to ' + v + ' GB', size(v)) }) }`. Example state: {\"size\":16}. Use Ace controls. Name Slider by `label`, text buttons by text, others by `aria-label`. Segmented takes `value`, `onValueChange` and `options: [{ value, label }]` with string values. Input takes `value`. Preview in `onValueChange`. Record the shown value in `onBlur`. Switch takes `checked` and `onCheckedChange`. Secondary buttons use `variant: 'outline'`. On Button, `unavailable: reason || null` replaces `disabled`. Keep shared inputs in JSON `state`. Derive results in render. No `useState` or `useReducer`. Make private atoms in the export. Read them via `useAtom` in render. `preview(ops)` shows only here. Use it during a press, key or text edit. Use `preview([])` to cancel. `change` ends text previews. Call `change(text, ops)` once at edit end. Use past tense with the new value. Omit `now` to remove a value. Replace arrays whole. Key editable records by id. Store numeric order in reorderable records. Drawings work by mouse and keyboard. Use unique plain `data-part` names. Ace controls outside a named part default to `label`, `aria-label`, then child text. Give repeated controls distinct `data-part` names. Skip headings and sentences. Use names, values and units only, in sentence case at full opacity. Fit 350-1200px. Ace adds outer padding. Use theme `var()` inline. `--foreground` text, `--card` surfaces, `--border` dividers, `--input` track/cell outlines. Only status uses `--warning-strong` or `--destructive`. Series use `--agent-3` (teal), `--agent-4` (blue), `--agent-5` (violet), `--agent-6` (magenta)." })),
	state: Type.Optional(Type.Unsafe<Panel["state"]>({ type: "object" })),
	change: Type.Optional(Type.Object({
		text: Type.String({ description: "Past-tense edit with new values. For suggestions, name each field and its proposed value." }),
		suggest: Type.Optional(Type.Literal(true)),
		ops: Type.Optional(Type.Array(Type.Object({
			path: Type.Array(Type.String(), { description: "Keys through existing state records to the value." }),
			now: Type.Optional(Type.Unsafe<JSONType>({ description: "The new value." })),
		}, { additionalProperties: false }), { description: "State edits, in order." })),
		part: Type.Optional(Type.String({ description: "A `data-part` set by the canvas or an Ace control's own name outside a named part." })),
	}, { additionalProperties: false, description: "Recorded edits show under your name." })),
}, { additionalProperties: false });

/** A tool result includes canvas values and the interface version when it shows the interface. */
function told({ id, title, state, suggestion }: Panel, details: {
	version?: string; source?: string; changes?: string[]; putBack?: string; message?: string;
} = {}) {
	return JSON.stringify({ id, title, ...details, state, suggestion });
}

function success(text: string): ToolExecutionResult {
	return { content: [{ type: "text", text }] };
}

function refuse(text: string): ToolExecutionResult {
	return { isError: true, content: [{ type: "text", text }] };
}

/** Give agents access to the channel's canvases and publish their pointers after commit. */
export function canvasTool(point: (author: string, panel: string, part: string) => void) {
	return defineExtension({
		name: "neuve-panels",
		tools: [defineTool({
			name: CANVAS_TOOL,
			description: "Use a live canvas over prose or HTML to show visuals, try behaviours, or build and explore interfaces. Use it when people want to see or try values before choosing. Not for code questions or project changes. Create with title, source and state. People and agents edit shared values. A person's edit sends no chat message. Read by id before answering about a canvas or suggesting. Edit with id, change.text and change.ops. In preview(), change() and change.ops, write to the paths of the fields that changed. Replace with id, version from a read, source and change.text. Reply with canvas title and model assumptions.\nWhen asked what to choose on a canvas, use change.suggest: true. The person chooses Keep or Put back. Suggest values in records keyed by id.\nCall start(text) in a button's click handler, in the same turn as any change(). A later call from a timer or after a request can offer words for a refused edit. Ace shows the exact words for the person to send with Start.",
			parameters,
			async execute({ id, version, title, source, state, change }, api, context) {
				const chat = api.conversationId;
				const by = `agent@${chat}`;
				let movedOn = false;
				const result = await api.commit(async tx => {
					if (change?.suggest && source !== undefined) return refuse("A suggestion changes values only.");
					if (id === undefined) {
						if (change?.suggest) return refuse("A suggestion needs a canvas id.");
						if (!title || !source) return refuse("A new canvas needs a title and source.");
						const panel: Panel = {
							id: crypto.randomUUID(), title, chat, call: api.callId, made: { by, at: Date.now() },
							source, state: state ?? {}, changes: [],
						};
						(await tx.doc(PanelsDoc)).panels[panel.id] = panel;
						return success(told(panel, { version: panel.id }));
					}
					const panel = await findPanel(tx, id);
					if (!panel) return refuse(unknownCanvas);
					const changes = interfaceChanges(panel).slice(-MAX_INTERFACE_CHANGES);
					const current = { version: changes.at(-1)?.id ?? panel.id, source: panel.source, changes: changes.map(change => change.text) };
					movedOn = source !== undefined && version !== current.version;
					if (movedOn) return success(`${CANVAS_MOVED_ON}\n${told(panel, current)}`);
					if (source !== undefined && !change) return refuse("Say what you changed in change.text when you replace the interface.");
					if (!change) {
						const settled = panel.changes.findLast(line => line.keptBy !== undefined || !line.ops.length);
						const putBack = settled?.ops.length === 0 ? settled.text : undefined;
						return success(told(panel, { ...current, putBack }));
					}
					const next = crypto.randomUUID();
					const ops = stateOps(change.ops ?? []);
					if (change.suggest) {
						const proposed = difference(panel.state, applyOps(panel, ops).state);
						if (proposed.some(op => hasList(op.if?.value) || hasList(op.now))) {
							return refuse("Suggest values in records keyed by id, not lists.");
						}
						if (!proposed.length) return success(told(panel, { message: "The canvas already has these values." }));
						panel.suggestion = { id: next, by, at: Date.now(), text: change.text, ops: stateOps(proposed) };
						return success(told(panel));
					}
					changePanel(panel, by, next, {
						text: change.text,
						ops: [...ops, ...(source === undefined ? [] : [{ path: ["source"], now: source }])],
					});
					return success(told(panel, source === undefined ? {} : { version: next }));
				}, context);
				if (!result.isError && !movedOn && id !== undefined && change?.part !== undefined) point(by, id, change.part);
				return result;
			},
		})],
	});
}

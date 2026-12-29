import { Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import type { JSONType } from "zod";
import { applyChange, interfaceChanges, stateOps, type Panel, type RequestedChange } from "./panel-change";
import { CANVAS_MOVED_ON, CANVAS_TOOL } from "./protocol";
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

const unknownCanvas = "Unknown canvas in this channel.";

/** Return the canvas in this transaction, or undefined if the channel has no such canvas. */
export async function findPanel(tx: Tx, id: string) {
	const { panels } = await tx.doc(PanelsDoc);
	return Object.hasOwn(panels, id) ? panels[id] : undefined;
}

type Change = RequestedChange & { text: string };

/** Record the change and return true if at least one operation applied. */
export function changePanel(panel: Panel | undefined, by: string, id: string, request: Change) {
	if (!panel) throw new Error(unknownCanvas);
	const { text, undoes } = request;
	if (undoes !== undefined) {
		const target = panel.changes.find(change => change.id === undoes);
		if (!target || (target.by !== by && !isAgent(target.by))) return false;
	}
	const applied = applyChange(panel, request);
	if (!applied.ops.length) return false;
	panel.changes.push({ id, by, at: Date.now(), text, ops: applied.ops, ...(undoes === undefined ? {} : { undoes }) });
	panel.source = applied.source;
	panel.state = applied.state;
	return true;
}

const parameters = Type.Object({
	id: Type.Optional(Type.String({ description: "The canvas to change or read." })),
	version: Type.Optional(Type.String({ description: "The version you edited." })),
	title: Type.Optional(Type.String({ description: "A short name for the tab." })),
	source: Type.Optional(Type.String({ description: "One plain JavaScript module, no JSX or imports: `export default ({ React, atom, useAtom, Button, Input, Segmented, Slider, Switch }) => { const h = React.createElement; return function Canvas({ state, change, preview }) { const size = now => [{ path: ['size'], now }]; return h(Slider, { label: 'Cache size', 'data-part': 'cache size', value: state.size, max: 64, format: v => v + ' GB', onValueChange: v => preview(size(v)), onValueCommit: v => change('Set the cache size to ' + v + ' GB', size(v)) }) } }`. Use these for every control, never a bare `button`. `Segmented` picks one of `options: [{ value, label }]`. It and `Input`, for text, take `value` and `onValueChange`; pass `Input` `onBlur` to call `change`. `Switch` takes `checked` and `onCheckedChange`. Give every `Button` but the main one `variant: 'outline'`. Name each control in view or by `aria-label`. There is no `useState`. `state` is JSON everyone shares: keep all a person can vary there and compute results while drawing. Keep what one person sees, such as a selection, in an `atom` made outside the component. `preview` shows ops in this window; `change` records them, once per action. Omit `now` to remove a value. A list is replaced whole, so keep editable items as records by id. Draw the rest in SVG or divs, and let people act on it by mouse and keyboard. Put `data-part`, a short plain name, on what people may point at. The title shows above: add no heading or sentences, only names, values and units, at full opacity. Fit 350 to 1200 pixels wide. For light and dark, style inline, never by class, with `var()` of `--foreground`, `--muted` for fills, `--border`, `--accent` (green), `--warning`, `--destructive`, and `--agent-1` to `--agent-6` for series." })),
	state: Type.Optional(Type.Unsafe<Panel["state"]>({ type: "object", description: "A new canvas's values." })),
	change: Type.Optional(Type.Object({
		text: Type.String({ description: "The item and its new value in the past tense, as in the example." }),
		ops: Type.Optional(Type.Array(Type.Object({
			path: Type.Array(Type.String(), { description: "Keys to the value." }),
			now: Type.Optional(Type.Unsafe<JSONType>({ description: "The new value." })),
		}, { additionalProperties: false }), { description: "The values to set." })),
		part: Type.Optional(Type.String({ description: "The data-part changed. Your pointer shows there." })),
	}, { additionalProperties: false, description: "Listed under your name." })),
}, { additionalProperties: false });

/** What an agent is told of a canvas. `seen` is what it now knows of the interface; a value change, which shows it none, names no version. */
function told({ id, title, state }: Panel, seen: { version?: string; source?: string; changes?: string[] } = {}) {
	return JSON.stringify({ id, title, ...seen, state });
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
			description: "Build a live canvas: a small interface beside this chat where people and you change the same values. Use it when someone asks to see, try or play with how something behaves, or to explore an interface idea, instead of describing it or writing an HTML file. Not for questions about the code or changes to the project. Send title, source and state to create, id alone to read, or id and change to set values. To replace the interface, read it first, then send id, its version, the edited source and change.text. In replies, use its title.",
			parameters,
			async execute({ id, version, title, source, state, change }, api, context) {
				const chat = api.conversationId;
				const by = `agent@${chat}`;
				let movedOn = false;
				const result = await api.commit(async tx => {
					if (id === undefined) {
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
					if (!change) return success(told(panel, current));
					const next = crypto.randomUUID();
					changePanel(panel, by, next, {
						text: change.text,
						ops: [...stateOps(change.ops ?? []), ...(source === undefined ? [] : [{ path: ["source"], now: source }])],
					});
					return success(told(panel, source === undefined ? {} : { version: next }));
				}, context);
				if (!result.isError && !movedOn && id !== undefined && change?.part !== undefined) point(by, id, change.part);
				return result;
			},
		})],
	});
}

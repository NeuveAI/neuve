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
	id: Type.Optional(Type.String({ description: "Canvas id." })),
	version: Type.Optional(Type.String({ description: "Version of the interface you edited." })),
	title: Type.Optional(Type.String({ description: "Short tab name." })),
	source: Type.Optional(Type.String({ description: "JS module. No JSX or imports. `export default ({ React, atom, useAtom, Button, Input, Segmented, Slider, Switch }) => function Canvas({ state, change, preview }) { const h = React.createElement; const size = now => [{ path: ['size'], now }]; return h(Slider, { label: 'Cache size', 'data-part': 'cache size', value: state.size, max: 64, format: v => v + ' GB', onValueChange: v => preview(size(v)), onValueCommit: v => change('Set the cache size to ' + v + ' GB', size(v)) }) }`. Example state: {\"size\":16}. Use Ace controls. Name Slider with `label`, text buttons by their text, and other controls with `aria-label`. Segmented takes `value`, `onValueChange` and `options: [{ value, label }]` with string values. Input takes `value`. Preview in `onValueChange`. Record the shown value in `onBlur`. Switch takes `checked` and `onCheckedChange`. Secondary buttons use `variant: 'outline'`. Keep shared inputs in JSON `state`. Compute results while drawing. React lacks `useState` and `useReducer`. Make private atoms in the export and read them with `useAtom` in the component. `preview(ops)` shows only here. Use it only during a press or key. End text previews with `change` or `preview([])`. Call `change(text, ops)` once at edit end. Use past tense and include the new value. Omit `now` to remove a value. Replace arrays whole. Key editable records by id. Store numeric order in reorderable records. Make drawings work by mouse and keyboard. Give pointer targets unique plain `data-part` names. Skip headings. Use names, values and units only, in sentence case at full opacity. Fit 350-1200px. Ace adds outer padding. Use inline `var()` in both themes. Text uses `--foreground`, surfaces `--muted` or `--card`, dividers `--border`. Reserve `--warning` (amber) and `--destructive` (red) for status. Series use `--agent-3` (teal), `--agent-4` (blue), `--agent-5` (violet), `--agent-6` (magenta)." })),
	state: Type.Optional(Type.Unsafe<Panel["state"]>({ type: "object" })),
	change: Type.Optional(Type.Object({
		text: Type.String({ description: "Describe the edit in past tense, with the new value." }),
		ops: Type.Optional(Type.Array(Type.Object({
			path: Type.Array(Type.String(), { description: "Keys through existing state records to the value." }),
			now: Type.Optional(Type.Unsafe<JSONType>({ description: "The new value." })),
		}, { additionalProperties: false }), { description: "State edits, in order." })),
		part: Type.Optional(Type.String({ description: "A displayed data-part to point at." })),
	}, { additionalProperties: false, description: "Recorded edits show under your name." })),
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
			description: "Use a live canvas over prose or HTML to see or try a behaviour or explore an interface. People and agents edit shared values beside the chat. Not for code questions or project changes. Create with title, source and state. Read by id. Edit with id, change.text and change.ops. Replace with id, version from a read, source and change.text. In your reply, use the canvas's title and state the model assumptions.",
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

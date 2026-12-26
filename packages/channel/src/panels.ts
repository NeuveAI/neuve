import { Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import { applyOps, stateOps, type Json, type Panel, type RequestedOp } from "./panel-change";
import { CANVAS_TOOL } from "./protocol";

declare const crypto: { randomUUID(): string };

export type PanelsState = { panels: Record<string, Panel> };
export const PanelsDoc = defineDoc<PanelsState>({
	kind: "neuve.panels",
	version: 1,
	scope: "session",
	initial: () => ({ panels: {} }),
});

const unknownCanvas = "Unknown canvas in this channel.";

/** Return the canvas in this transaction, or undefined if the channel has no such canvas. */
export async function findPanel(tx: Tx, id: string) {
	const { panels } = await tx.doc(PanelsDoc);
	return Object.hasOwn(panels, id) ? panels[id] : undefined;
}

type Change = { text: string; ops: RequestedOp[]; undoes?: string };

/**
 * Says whether the canvas holds the change. A retry counts; a change that takes back one it doesn't hold,
 * or whose operations all missed, does not.
 */
export function changePanel(panel: Panel | undefined, by: string, id: string, { text, ops, undoes }: Change) {
	if (!panel) throw new Error(unknownCanvas);
	if (panel.changes.some(change => change.id === id)) return true;
	if (undoes !== undefined && !panel.changes.some(change => change.id === undoes)) return false;
	const applied = applyOps(panel, ops);
	if (!applied.ops.length) return false;
	panel.changes.push({ id, by, at: Date.now(), text, ops: applied.ops, ...(undoes === undefined ? {} : { undoes }) });
	panel.source = applied.source;
	panel.state = applied.state;
	return true;
}

const parameters = Type.Object({
	id: Type.Optional(Type.String({ description: "The canvas to change or read, from the call that made it." })),
	title: Type.Optional(Type.String({ description: "What the canvas is, such as \"Build queue bench\". People see it on its tab." })),
	source: Type.Optional(Type.String({ description: "One plain JavaScript module, with no JSX and no imports: `export default ({ React }) => function Canvas({ state, change, preview }) { const h = React.createElement; return h(\"div\", null, state.floor) }`. `state` is the shared JSON everyone sees. `change(text, ops)` changes it for everyone; text names the thing and its new value in a short past-tense sentence, such as \"Moved the floor to 24 GB\". `preview(ops)` shows ops in this window only, while a drag or slider is still moving. Call `change` once when the gesture ends, never for each step. An op is `{ path: [\"floor\"], now: 24 }`; leave out `now` to remove the value. A list is replaced whole, so keep items that people add or edit as records by id: `{ jobs: { a: { start: 0 } } }`, changed with `path: [\"jobs\", \"a\", \"start\"]`. Keep everything a person can vary in `state` and compute results from it while drawing. Use `React.useState` only for what one person sees, such as an open menu. Let people act on the drawing itself, by mouse and keyboard. Put `data-part=\"floor\"`, a short name in plain words, on each element people may point at. Its title already shows above it, so it has no heading of its own, no label above a heading and no sentences. Its text is names, values and units, in plain words and sentence case. Explanations go in your reply. Use full-contrast text: `var(--foreground)`, or `var(--background)` on a filled colour. The interface fills its tab, 350 to 1200 pixels wide, inherits the font, and works in light and dark if its inline styles use these colours: `var(--background)`, `var(--card)`, `var(--muted)` for fills, `var(--border)`, `var(--accent)` green, `var(--warning)`, `var(--destructive)`, and `var(--agent-1)` to `var(--agent-6)` to tell series apart." })),
	state: Type.Optional(Type.Unsafe<Panel["state"]>({ type: "object", description: "The first values. Only when making a canvas." })),
	change: Type.Optional(Type.Object({
		text: Type.String({ description: "What you changed and any new value, in a short past-tense sentence." }),
		ops: Type.Optional(Type.Array(Type.Object({
			path: Type.Array(Type.String(), { description: "The keys that lead to the value." }),
			now: Type.Optional(Type.Unsafe<Json>({ description: "The new value." })),
		}, { additionalProperties: false }), { description: "The values to set, in order." })),
		part: Type.Optional(Type.String({ description: "The data-part this change is about. Your pointer shows there." })),
	}, { additionalProperties: false, description: "One change, listed under your name in the canvas's history." })),
}, { additionalProperties: false });

function refuse(text: string): ToolExecutionResult {
	return { isError: true, content: [{ type: "text", text }] };
}

/** Give agents access to the channel's canvases and publish their pointers after commit. */
export function canvasTool(point: (author: string, panel: string, part: string) => void) {
	return defineExtension({
		name: "neuve-panels",
		tools: [defineTool({
			name: CANVAS_TOOL,
			description: "Build a live canvas: a small interactive interface that opens beside this chat, where people and you change the same values together. Use it when someone asks to see, try or play with how something behaves, or to explore an idea as an interface or prototype. Build the canvas instead of describing the behaviour in text or writing an HTML file. Leave it out when they ask about the code itself, such as what it does or how two parts of it differ, or for a change to their project. Without an id it makes a canvas from title and source. With an id it changes that canvas: change sets values, source with a change replaces the interface and keeps the values. A call with only the id reads the canvas and what people have set. In replies, call it by its title.",
			parameters,
			async execute({ id, title, source, state, change }, api, context) {
				if (id !== undefined && source !== undefined && !change) {
					return refuse("Say what you changed in change.text when you replace the interface.");
				}
				const chat = api.conversationId;
				const by = `agent@${chat}`;
				const text = await api.commit(async tx => {
					if (id === undefined) {
						if (!title || !source) return;
						const panel: Panel = {
							id: crypto.randomUUID(), title, chat, call: api.callId, made: { by, at: Date.now() },
							source, state: state ?? {}, changes: [],
						};
						(await tx.doc(PanelsDoc)).panels[panel.id] = panel;
						return JSON.stringify({ id: panel.id, title, state: panel.state });
					}
					const panel = await findPanel(tx, id);
					if (!panel) return;
					if (change) changePanel(panel, by, crypto.randomUUID(), {
						text: change.text,
						ops: [...stateOps(change.ops ?? []), ...(source === undefined ? [] : [{ path: ["source"], now: source }])],
					});
					return JSON.stringify({ id, title: panel.title, state: panel.state,
						...(source === undefined && !change ? { source: panel.source } : {}) });
				}, context);
				if (!text) return refuse(id === undefined ? "A new canvas needs a title and source." : unknownCanvas);
				if (id !== undefined && change?.part !== undefined) point(by, id, change.part);
				return { content: [{ type: "text", text }] };
			},
		})],
	});
}

import { Type } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, type ToolExecutionResult, type Tx } from "@earendil-works/pi-durable";
import { applyChange, interfaceChanges, stateOps, type Json, type Panel, type RequestedChange } from "./panel-change";
import { CANVAS_TOOL } from "./protocol";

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

/**
 * Says whether the canvas holds the change. A retry counts; a change that takes back one it doesn't hold,
 * or whose operations all missed, does not.
 */
export function changePanel(panel: Panel | undefined, by: string, id: string, request: Change) {
	if (!panel) throw new Error(unknownCanvas);
	if (panel.changes.some(change => change.id === id)) return true;
	const applied = applyChange(panel, request);
	if (!applied.ops.length) return false;
	const { text, undoes } = request;
	panel.changes.push({ id, by, at: Date.now(), text, ops: applied.ops, ...(undoes === undefined ? {} : { undoes }) });
	panel.source = applied.source;
	panel.state = applied.state;
	return true;
}

const parameters = Type.Object({
	id: Type.Optional(Type.String({ description: "The canvas to change or read, from the call that made it." })),
	version: Type.Optional(Type.String({ description: "The version of the interface you edited." })),
	title: Type.Optional(Type.String({ description: "What the tab shows, such as \"Build queue bench\"." })),
	source: Type.Optional(Type.String({ description: "One plain JavaScript module, with no JSX and no imports: `export default ({ React }) => function Canvas({ state, change, preview }) { const h = React.createElement; return h(\"div\", null, state.floor) }`. `state` is the shared JSON everyone sees. `change(text, ops)` changes it for everyone; text names the thing and its new value in a short past-tense sentence, such as \"Moved the floor to 24 GB\". `preview(ops)` shows ops in this window only, while a drag or slider is still moving. Call `change` once when the gesture ends, never for each step. An op is `{ path: [\"floor\"], now: 24 }`; leave out `now` to remove the value. A list is replaced whole, so keep items that people add or edit as records by id: `{ jobs: { a: { start: 0 } } }`, changed with `path: [\"jobs\", \"a\", \"start\"]`. Keep everything a person can vary in `state` and compute results from it while drawing. Use `React.useState` only for what one person sees, such as an open menu. Let people act on the drawing itself, by mouse and keyboard. Put `data-part=\"floor\"`, a short name in plain words, on each element people may point at. Its title shows above it, so it has no heading of its own, no label above a heading and no sentences. Its text is names, values and units, in plain words and sentence case. Explanations go in your reply. Use full-contrast text, at full opacity: `var(--foreground)`, or `var(--background)` on a filled colour. The interface fills its tab, 350 to 1200 pixels wide, inherits the font, and works in light and dark if its inline styles use these colours: `var(--background)`, `var(--card)`, `var(--muted)` for fills, `var(--border)`, `var(--accent)` green, `var(--warning)`, `var(--destructive)`, and `var(--agent-1)` to `var(--agent-6)` to tell series apart." })),
	state: Type.Optional(Type.Unsafe<Panel["state"]>({ type: "object", description: "Initial values for a new canvas." })),
	change: Type.Optional(Type.Object({
		text: Type.String({ description: "What changed and any new value, briefly in past tense." }),
		ops: Type.Optional(Type.Array(Type.Object({
			path: Type.Array(Type.String(), { description: "Keys to the value." }),
			now: Type.Optional(Type.Unsafe<Json>({ description: "The new value." })),
		}, { additionalProperties: false }), { description: "The values to set, in order." })),
		part: Type.Optional(Type.String({ description: "The data-part this change is about. Your pointer shows there." })),
	}, { additionalProperties: false, description: "One change, listed under your name." })),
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
			description: "Build a live canvas: a small interactive interface beside this chat where people and you change the same values. Use it when someone asks to see, try or play with how something behaves, or to explore an idea as an interface or prototype. Build the canvas instead of describing the behaviour in text or writing an HTML file. Leave it out when they ask about the code itself, such as what it does or how two parts of it differ, or for a change to their project. Send title and source without id to create, id alone to read the interface and values, or id and change to set values. To replace the interface, first read it, then send id, its version, the edited source and, in change.text, what you changed; the values stay. In replies, use its title.",
			parameters,
			async execute({ id, version, title, source, state, change }, api, context) {
				const chat = api.conversationId;
				const by = `agent@${chat}`;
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
					if (source !== undefined) {
						if (version !== current.version) return refuse(`The interface has changed since the version you started from, so nothing was recorded; make your change to the current one below and send it with its version.\n${told(panel, current)}`);
						if (!change) return refuse("Say what you changed in change.text when you replace the interface.");
					}
					if (!change) return success(told(panel, current));
					const next = crypto.randomUUID();
					changePanel(panel, by, next, {
						text: change.text,
						ops: [...stateOps(change.ops ?? []), ...(source === undefined ? [] : [{ path: ["source"], now: source }])],
					});
					return success(told(panel, source === undefined ? {} : { version: next }));
				}, context);
				if (!result.isError && id !== undefined && change?.part !== undefined) point(by, id, change.part);
				return result;
			},
		})],
	});
}

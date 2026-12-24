import { type Node, Schema } from "prosemirror-model";
import { schema as base } from "prosemirror-markdown";

const nodes = base.spec.nodes.update("hard_break", {
	...base.spec.nodes.get("hard_break")!,
	leafText: () => "\n",
}).addBefore("text", "emoji", {
	group: "inline",
	inline: true,
	atom: true,
	selectable: false,
	leafText: (node) => `:${node.attrs.name}:`,
	attrs: {
		id: {},
		name: {},
		src: {},
	},
	toDOM: (node) => [
		"img",
		{
			class: "custom-emoji",
			src: node.attrs.src,
			alt: node.attrs.name,
			title: `:${node.attrs.name}:`,
			"data-emoji-id": node.attrs.id,
		},
	],
	parseDOM: [{
		tag: "img[data-emoji-id]",
		getAttrs: (dom) => ({
			id: (dom as HTMLElement).getAttribute("data-emoji-id"),
			name: (dom as HTMLElement).getAttribute("alt"),
			src: (dom as HTMLElement).getAttribute("src"),
		}),
	}],
}).addBefore("text", "mention", {
	group: "inline",
	inline: true,
	atom: true,
	selectable: false,
	leafText: (node) => `@${node.attrs.name}`,
	attrs: {
		id: { default: null },
		name: {},
		avatar: { default: null },
		label: { default: null },
	},
	toDOM: (node) => [
		"span",
		{
			class: "mention",
			"data-mention-id": node.attrs.id,
			"data-mention-name": node.attrs.name,
			...(node.attrs.label ? { "data-mention-label": node.attrs.label } : {}),
		},
		...(node.attrs.avatar
			? [
				["img", {
					class: "mention-avatar",
					src: node.attrs.avatar,
					alt: "",
				}] as const,
			]
			: []),
		node.attrs.label || node.attrs.name,
	],
	parseDOM: [{
		tag: "span[data-mention-name]",
		getAttrs: (dom) => ({
			id: (dom as HTMLElement).getAttribute("data-mention-id"),
			name: (dom as HTMLElement).getAttribute("data-mention-name"),
			label: (dom as HTMLElement).getAttribute("data-mention-label"),
			avatar: (dom as HTMLElement).querySelector("img")?.getAttribute("src") || null,
		}),
	}],
}).addBefore("text", "plan", {
	group: "inline",
	inline: true,
	atom: true,
	selectable: false,
	leafText: () => "&plan.md",
	toDOM: () => [
		"span",
		{
			class: "document-reference",
			"data-plan-reference": "",
		},
		["span", { class: "document-reference-copy" }, "&"],
		"plan.md",
	],
	parseDOM: [{ tag: "span[data-plan-reference]" }],
});

const marks = base.spec.marks
	.addToEnd("underline", {
		parseDOM: [
			{ tag: "u" },
			{
				style: "text-decoration",
				getAttrs: (value) =>
					typeof value === "string" && value.includes("underline")
						? null
						: false,
			},
		],
		toDOM: () => ["u", 0],
	})
	.addToEnd("strike", {
		parseDOM: [
			{ tag: "s" },
			{ tag: "del" },
			{ tag: "strike" },
			{
				style: "text-decoration",
				getAttrs: (value) =>
					typeof value === "string" && value.includes("line-through")
						? null
						: false,
			},
		],
		toDOM: () => ["s", 0],
	});

const schema = new Schema({ nodes, marks });

type Saved = { type: string; attrs?: Record<string, unknown>; content?: Saved[]; marks?: unknown[] };

function known(json: Saved): Record<string, unknown> {
	if (!schema.nodes[json.type]) return { type: "text", text: `&${json.attrs?.name}`, marks: json.marks };
	return json.content ? { ...json, content: json.content.map(known) } : json;
}

/**
 * Read a document kept in browser storage or sent by another tab. An earlier version's can hold a
 * reference type the schema no longer has, which ProseMirror refuses; it reads as the text it
 * showed, `&name.md`.
 */
function readSaved(json: Record<string, unknown>): Node {
	return schema.nodeFromJSON(known(json as Saved));
}

export { readSaved, schema };

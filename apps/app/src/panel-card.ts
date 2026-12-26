import { CANVAS_TOOL } from "@ace/channel/protocol";
import type { People } from "@ace/host/protocol";
import type { CanvasCardView } from "@ace/ui";
import { recordTime } from "@ace/ui/time";

import { AGENT_ALIAS } from "./agent-mention";
import type { AgentName } from "@ace/channel/protocol";
import type { PanelFacts } from "./panel-state";
import { authorName } from "./timeline";
import type { Tool } from "./transcript";

const CHANNELS = new Map();

/** Who made or changed a canvas: a person, a build's agent by its role, or the channel's agent. */
export function panelAuthor(author: string, people: People, agents: ReadonlyMap<string, AgentName>): string {
	return author.startsWith("agent@") && !agents.has(author) ? AGENT_ALIAS.label : authorName(author, people, CHANNELS, agents);
}

/** Each canvas's card by the call that made it, for the chat it was made in. */
export function panelCards(panels: PanelFacts[], chat: number, name: (author: string) => string): Map<string, CanvasCardView> {
	return new Map(
		panels.filter((panel) => panel.chat === chat).map(({ id, title, call, made }) => [
			call,
			{ canvas: id, title, meta: `Built by ${name(made.by)}, ${recordTime(made.at, made.at)}` },
		]),
	);
}

/** The canvas tool's row in plain words; what it made shows in its card, so the row keeps only a refusal's reason. */
export function panelTool(tool: Tool): { name: string; summary?: string; result?: string } | undefined {
	if (tool.name !== CANVAS_TOOL) return;
	const { id, title, source, change } = (tool.args ?? {}) as { id?: string; title?: string; source?: string; change?: { text?: string } };
	return {
		name: !id ? "Build canvas" : change || source ? "Change canvas" : "Read canvas",
		summary: change?.text ?? title,
		result: tool.result?.error ? tool.result.text : "",
	};
}

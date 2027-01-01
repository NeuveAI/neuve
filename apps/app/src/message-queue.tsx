import type { AgentName, QueuedMessage } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { IconFileText } from "@ace/ui/icons";

import { AGENT_ALIAS } from "./agent-mention";
import { commentWords, type Said } from "./plan-comments";
import { reviewNotice } from "./review-card";
import { authorName } from "./timeline";

/** Ends the list at the last message that fits whole in its 192px, and again when a message changes height. A first message too tall for them scrolls. */
function whole(list: HTMLOListElement | null) {
	if (!list) return;
	const rows = [...list.children];
	const fit = () => {
		const top = list.getBoundingClientRect().top - list.scrollTop;
		const end = rows.map((row) => row.getBoundingClientRect().bottom - top).findLast((bottom) => bottom <= 192);
		list.style.maxBlockSize = end ? `${end}px` : "";
	};
	fit();
	const heights = new ResizeObserver(fit);
	for (const row of rows) heights.observe(row);
	return () => heights.disconnect();
}

/** Authors are named as the timeline names them. */
export function MessageQueue({ messages, said, people, channels, agents, locked }: {
	messages: QueuedMessage[];
	said: ReadonlyMap<number, { said: Said[] }>;
	people: Record<string, string>;
	channels: Map<string, Listing>;
	agents?: ReadonlyMap<string, AgentName>;
	/** A build's agent's chat, where every input asks the agent. */
	locked?: boolean;
}) {
	// The channel's input that starts the turn after Plan mode turns on is no one's message.
	messages = messages.filter((message) => message.system?.kind !== "neuve:plan:entered");
	if (!messages.length) return null;
	return (
		<section
			aria-label="Queued messages"
			className="mb-2 overflow-hidden rounded-lg border border-border bg-(--nv-expand) text-xs/4.5"
		>
			<div className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 text-muted-foreground">
				<p role="status">
					{messages.length} queued {messages.length === 1 ? "message" : "messages"}
				</p>
				<span>Waiting for the agent</span>
			</div>
			<ol ref={(list) => whole(list)} className="max-h-48 overflow-y-auto overscroll-contain divide-y divide-border">
				{messages.map((message) => {
					// The host's review wake waits here too; it is Neuve's note to the agent, not a person's.
					if (reviewNotice(message)) {
						return (
							<li key={message.submission} className="px-3 py-2 text-muted-foreground">
								<span className="font-medium">{AGENT_ALIAS.label}</span>{" "}
								will tell the agent the review ended
							</li>
						);
					}
					return (
						<li key={message.submission} className="px-3 py-2">
							<div className="mb-1 flex min-w-0 items-center gap-2 text-muted-foreground">
								<span className="truncate font-medium">
									{message.system ? AGENT_ALIAS.label : authorName(message.author, people, channels, agents)}
								</span>
								{!locked && (
									<span className="shrink-0">{message.invoked ? `@${AGENT_ALIAS.name}` : "Chat"}</span>
								)}
							</div>
							{message.text && (
								<p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
									{said.has(message.submission) ? commentWords(said.get(message.submission)!.said) : message.text}
								</p>
							)}
							{(message.images || message.files) && (
								<div className="mt-2 flex flex-wrap gap-2">
									{message.images?.map((image, index) => (
										<img
											key={index}
											src={`data:${image.mimeType};base64,${image.data}`}
											alt={`Queued attachment ${index + 1}`}
											className="size-12 rounded-sm object-cover ring-1 ring-foreground/10"
										/>
									))}
									{message.files?.map((file, index) => (
										<span key={index} className="flex h-12 max-w-60 items-center gap-1.5 rounded-sm bg-card pr-3 pl-2.5 ring-1 ring-foreground/10">
											<IconFileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
											<span className="truncate">{file.name}</span>
										</span>
									))}
								</div>
							)}
						</li>
					);
				})}
			</ol>
		</section>
	);
}

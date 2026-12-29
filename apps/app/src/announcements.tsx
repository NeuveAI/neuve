import { useLocalAtom } from "@ace/ui/local-atom";

import type { ApprovalCardView } from "./approval-card";
import type { Item, Tool } from "./transcript";
import { underWay } from "./under-way";

type Reply = Extract<Item, { kind: "reply" }>;

/** The newest reply whose run has ended. */
export function finishedReply(items: Item[], busy: boolean, turn?: number): Reply | undefined {
	return items.findLast((item): item is Reply => item.kind === "reply" && !underWay(item, busy, turn));
}

/**
 * Tells a screen reader, once each, that a reply finished, a question is asked or a permission is
 * requested. A reply the chat already held when it opened is not told; a question or request still
 * waiting is. Draw one for as long as the chat shows.
 */
export function Announcements({ who, reply, question, approvals }: {
	/** Who asks and replies. */
	who: string;
	reply?: Reply;
	question?: Tool | false;
	approvals: readonly ApprovalCardView[];
}) {
	const id = reply && (reply.turn ?? reply.key);
	const [held] = useLocalAtom(() => id);
	return (
		<div aria-live="polite" className="sr-only">
			{reply && id !== held && <p key={id}>{reply.error ? `${who} failed` : reply.stopped ? `${who} stopped` : `${who} replied`}</p>}
			{question && <p key={question.call}>{who} needs your input</p>}
			{approvals.map((view) => <p key={view.request}>{who} needs permission: {view.title}</p>)}
		</div>
	);
}

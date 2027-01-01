import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { plainLines } from "@neuve/review-rules/file-lines-anchor";
import { Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import type { PlanCardView } from "../../types";
import { controlHeight } from "../../lib/control-height";
import { leaving } from "../../lib/leaving";
import { pressOnce } from "../../lib/press-once";
import { intent } from "../../lib/scroll";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { PlanBadge, planAction } from "../requests/plan";
import {
	AfterBlock,
	CommentChip,
	CommentComposer,
	keptCount,
	type PlanCommentActions,
	PlanCommentCard,
	type PlanSelection,
	selectionIn,
	usePlanHighlights,
} from "./plan-comments";

const md = new MarkdownIt({ html: false, linkify: false });

/** The Comment chip's height and its gap from the selection. */
const chipHeight = () => controlHeight(28) + 4;

type Node = { token: Token; children: Node[] };

/** Nests markdown-it's flat open and close tokens into a tree. */
function tree(tokens: Token[]): Node[] {
	let root: Node[] = [];
	let stack: Node[][] = [root];
	for (let token of tokens) {
		if (token.nesting === -1) {
			stack.pop();
			continue;
		}
		let node: Node = { token, children: token.children ? tree(token.children) : [] };
		stack.at(-1)!.push(node);
		if (token.nesting === 1) stack.push(node.children);
	}
	return root;
}

function safe(href: string | null) {
	return href && /^https?:\/\//i.test(href) ? href : undefined;
}

function inline(nodes: Node[]): ReactNode[] {
	return nodes.map(({ token, children }, index) => {
		switch (token.type) {
			case "text":
				return token.content;
			case "code_inline":
				return <code key={index} className="rounded-[4px] bg-muted box-decoration-clone px-1 py-px font-mono text-[.9em]">{token.content}</code>;
			case "strong_open":
				return <strong key={index} className="font-semibold">{inline(children)}</strong>;
			case "em_open":
				return <em key={index}>{inline(children)}</em>;
			case "s_open":
				return <s key={index}>{inline(children)}</s>;
			case "link_open": {
				let href = safe(token.attrGet("href"));
				return href
					? <a key={index} href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2">{inline(children)}</a>
					: <span key={index}>{inline(children)}</span>;
			}
			case "softbreak":
				return " ";
			case "hardbreak":
				return <br key={index} />;
			default:
				return token.content;
		}
	});
}

/** Each block keeps the plan file's lines it came from, for later comments anchored to them. */
function lines(token: Token) {
	return token.map ? `${token.map[0] + 1}-${token.map[1]}` : undefined;
}

/** What to show after a block: comments placed at it, keyed by the block's node. */
type After = ReadonlyMap<Node, ReactNode[]>;

/** The innermost block holding `line`; a table and a list item's words are each one block. */
function blockAt(nodes: Node[], line: number): Node | undefined {
	for (let node of nodes) {
		let map = node.token.map;
		if (!map || node.token.type === "inline" || line <= map[0] || line > map[1]) continue;
		let inner = node.token.type === "table_open" ? undefined : blockAt(node.children, line);
		// A list item's own words are its paragraph; what follows them goes under the item.
		return node.token.type === "list_item_open" && inner?.token.type === "paragraph_open" ? node : inner ?? node;
	}
}

/** The section heading whose words are `section`, as the anchor rule names a section. */
function headingFor(nodes: Node[], section: string): Node | undefined {
	for (let node of nodes) {
		if (node.token.type === "heading_open" && plainLines([{ line: 0, text: node.children[0]?.token.content ?? "" }]) === section) return node;
		let found = headingFor(node.children, section);
		if (found) return found;
	}
}

/** Where something goes after the plan's blocks: at the block of a line, or under a section. */
type PlanSlot = { key: string; at: { line: number } | { section: string }; node: ReactNode };

function place(nodes: Node[], slots: PlanSlot[]) {
	let after = new Map<Node, ReactNode[]>();
	let top: ReactNode[] = [];
	for (let slot of slots) {
		let node = "line" in slot.at ? blockAt(nodes, slot.at.line) : headingFor(nodes, slot.at.section);
		let item = <Fragment key={slot.key}>{slot.node}</Fragment>;
		if (node) after.set(node, [...after.get(node) ?? [], item]);
		else top.push(item);
	}
	return { after, top };
}

/** `start` numbers an ordered list's items from the plan's own first number. */
function blocks(nodes: Node[], after: After, start?: number): ReactNode[] {
	return nodes.map((node, index) => {
		let element = block(node, index, after, start);
		let placed = after.get(node);
		return placed && node.token.type !== "list_item_open"
			? <Fragment key={index}>{element}<AfterBlock>{placed}</AfterBlock></Fragment>
			: element;
	});
}

function block(node: Node, index: number, after: After, start?: number): ReactNode {
	let { token, children } = node;
	let line = lines(token);
	switch (token.type) {
		case "heading_open":
			return token.tag === "h1"
				? <h2 key={index} data-lines={line} className="pt-4.5 pb-1 text-base leading-[22px] font-semibold">{inline(children[0]?.children ?? [])}</h2>
				: <h3 key={index} data-lines={line} className="pt-4.5 pb-1 font-semibold">{inline(children[0]?.children ?? [])}</h3>;
		case "paragraph_open":
			return <p key={index} data-lines={line} className="py-1 in-[blockquote]:not-last:pb-2 in-[blockquote]:py-0 in-[li]:py-0 in-[li]:not-first:pt-2">{inline(children[0]?.children ?? [])}</p>;
		case "inline":
			return <span key={index}>{inline(children)}</span>;
		case "bullet_list_open":
			return <ul key={index} data-lines={line} className="flex flex-col">{blocks(children, after)}</ul>;
		case "ordered_list_open": {
			let first = Number(token.attrGet("start") ?? 1);
			return <ol key={index} start={first} data-lines={line} className="flex flex-col">{blocks(children, after, first)}</ol>;
		}
		case "list_item_open":
			return (
				<li key={index} data-lines={line} className="flex py-0.5">
					<span aria-hidden className="w-[22px] shrink-0 text-(--nv-ink-2) tabular-nums">{start === undefined ? "•" : `${start + index}.`}</span>
					<div className="min-w-0 flex-1">
						{blocks(children, after)}
						{after.has(node) && <AfterBlock className="-ml-[22px]">{after.get(node)}</AfterBlock>}
					</div>
				</li>
			);
		case "fence":
		case "code_block":
			return <pre key={index} data-lines={line} className="my-1.5 overflow-x-auto rounded-md bg-muted px-3 py-2.5 font-mono text-xs/5">{token.content}</pre>;
		case "blockquote_open":
			return <blockquote key={index} data-lines={line} className="my-1.5 border-l-2 border-edge py-0.5 pl-3 text-(--nv-ink-2)">{blocks(children, after)}</blockquote>;
		case "hr":
			return <hr key={index} className="my-3 border-edge" />;
		case "table_open":
			return (
				<div key={index} data-lines={line} className="my-1.5 overflow-x-auto wrap-normal">
					<table className="text-ui">{blocks(children, after)}</table>
				</div>
			);
		case "thead_open":
			return <thead key={index}>{blocks(children, after)}</thead>;
		case "tbody_open":
			return <tbody key={index}>{blocks(children, after)}</tbody>;
		case "tr_open":
			return <tr key={index} className="border-b border-border">{blocks(children, after)}</tr>;
		case "th_open":
		case "td_open": {
			let Cell: "th" | "td" = token.type === "th_open" ? "th" : "td";
			return <Cell key={index} className="py-[5px] pr-5 text-left align-top [th]:font-semibold">{inline(children[0]?.children ?? [])}</Cell>;
		}
		default:
			// Anything else still shows: its children, else its own text, so no part of the plan is hidden.
			return children.length
				? <div key={index} data-lines={line}>{blocks(children, after)}</div>
				: token.content
				? <p key={index} data-lines={line} className="py-1 whitespace-pre-wrap">{token.content}</p>
				: null;
	}
}

/** The plan's Markdown, without a leading level-one heading that repeats the title. */
export function PlanDocument({ text, title, slots = [] }: { text: string; title: string; slots?: PlanSlot[] }) {
	let nodes = useMemo(() => {
		let nodes = tree(md.parse(text, {}));
		let first = nodes[0];
		let heading = first?.token.type === "heading_open" && first.token.tag === "h1"
			? first.children[0]?.token.content.trim()
			: undefined;
		return heading !== undefined && heading === title.trim() ? nodes.slice(1) : nodes;
	}, [text, title]);
	let { after, top } = place(nodes, slots);
	return (
		<div className="flex flex-col text-sm leading-[22px] wrap-anywhere text-pretty text-foreground [&>:first-child:not(h2,h3)]:mt-3">
			{top.length > 0 && <AfterBlock>{top}</AfterBlock>}
			{blocks(nodes, after)}
		</div>
	);
}

/** Each comment's card where its passage sits now, and the composer under the passage selected. */
function commentSlots(
	comments: PlanCommentActions,
	composing: (PlanSelection & { key: number }) | undefined,
	onClose: () => void,
	returnFocus: () => void,
): PlanSlot[] {
	let slots = comments.list.map((comment): PlanSlot => {
		let { placement } = comment;
		let at = placement.kind === "stays"
			? { line: placement.lines.at(-1)!.line }
			: placement.kind === "changed" && placement.added.length
			? { line: placement.added.at(-1)!.line }
			: { section: comment.section };
		return { key: comment.id, at, node: <PlanCommentCard comment={comment} actions={comments} returnFocus={returnFocus} /> };
	});
	if (composing && comments.keep) {
		let keep = comments.keep;
		slots.push({
			key: `composer-${composing.key}`,
			at: { line: composing.lines.at(-1)!.line },
			node: (
				<CommentComposer
					popover
					action="Comment"
					returnFocus={returnFocus}
					onCancel={onClose}
					onSubmit={async (text) => {
						await keep(composing, text);
						onClose();
					}}
				/>
			),
		});
	}
	return slots;
}

export type PlanViewProps = {
	plan: Pick<PlanCardView, "title" | "state" | "meta" | "notStarted" | "startable">;
	/** The plan's text; absent while it loads. */
	text?: string;
	/** Why the text could not be read. */
	error?: string;
	/** Present while the plan is a draft to approve or is `startable`. */
	approve?: {
		onApprove: () => void;
		approving: boolean;
		/** Why approving is off while the plan shows; the button says so on hover, on focus and on a tap. */
		blocked?: string;
		error?: string;
	};
	/** The comments on this plan, and what the person may do with them. */
	comments?: PlanCommentActions;
	/** Sends every comment and reply the person keeps on the plan, together; `note` says why the last send held something back. */
	send?: { onSend: () => void; sending: boolean; error?: string; note?: string };
	className?: string;
};

/** The Plan tab: the plan as a document, commented on, and approved or started from its footer, which also says why an approved plan has not started. */
export function PlanView({ plan, text, error, approve, comments, send, className }: PlanViewProps) {
	let scroller = useRef<HTMLDivElement>(null);
	let paper = useRef<HTMLDivElement>(null);
	let toWords = () => scroller.current?.focus({ preventScroll: true });
	let title = useId();
	let [chip, setChip] = useLocalAtom<PlanSelection & { top: number; left: number; side: "top" | "bottom"; closing?: boolean } | undefined>(() => undefined);
	let [composing, setComposing] = useLocalAtom<PlanSelection & { key: number } | undefined>(() => undefined);
	usePlanHighlights(paper, comments?.list ?? [], composing, text);
	let kept = comments ? keptCount(comments.list) : 0;
	// The chip follows a finished selection of whole plan lines whose words match the file.
	let select = () => {
		let root = paper.current;
		let found = root && text !== undefined && comments?.keep ? selectionIn(root, text) : undefined;
		if (!root || !found) return setChip((open) => open && { ...open, closing: true });
		// Above the selection's first line, else under its last, and always inside the pane's
		// visible band, whatever part of the selection is scrolled out.
		let box = root.getBoundingClientRect();
		let pane = scroller.current!.getBoundingClientRect();
		let chip = chipHeight();
		let above = found.first.top - pane.top >= chip;
		let left = Math.max(0, Math.min((above ? found.first.left : found.last.right - 48) - box.left, root.clientWidth - 96));
		let top = Math.min(Math.max(above ? found.first.top - chip : found.last.bottom + 4, pane.top), pane.bottom - chip);
		setChip({ lines: found.lines, quote: found.quote, top: top - box.top, left, side: above ? "top" : "bottom" });
	};
	// A selection can end outside the plan, or by keyboard, so the document's events decide.
	let latest = useRef(select);
	latest.current = select;
	useEffect(() => {
		let finish = () => requestAnimationFrame(() => latest.current());
		let keys = (event: KeyboardEvent) => event.shiftKey && finish();
		document.addEventListener("pointerup", finish);
		document.addEventListener("keyup", keys);
		return () => {
			document.removeEventListener("pointerup", finish);
			document.removeEventListener("keyup", keys);
		};
	}, []);
	// After the person sends, the agent's latest answer stays in view with as much of its card as
	// fits, until they scroll the pane themselves, as the chat's timeline stops following then.
	let following = useRef(false);
	let target = useRef<{ comment: string; message: string } | undefined>(undefined);
	let seen = useRef<Set<string> | undefined>(undefined);
	useEffect(() => {
		let el = scroller.current!;
		let person = intent(el);
		let scrolled = () => {
			if (!person.manual()) return;
			following.current = false;
			target.current = undefined;
		};
		el.addEventListener("scroll", scrolled, { passive: true });
		return () => {
			person.stop();
			el.removeEventListener("scroll", scrolled);
		};
	}, []);
	let list = comments?.list ?? [];
	let messages = list.flatMap((comment) => comment.messages.map((message) => message.id)).join();
	useLayoutEffect(() => {
		let before = seen.current;
		seen.current = new Set(messages.split(","));
		for (let comment of list) {
			for (let message of comment.messages) {
				if (following.current && message.agent && !before?.has(message.id)) target.current = { comment: comment.id, message: message.id };
			}
		}
		if (!target.current) return;
		let { comment, message } = target.current;
		scroller.current?.querySelector(`[data-plan-comment="${CSS.escape(comment)}"]`)?.scrollIntoView({ block: "nearest" });
		scroller.current?.querySelector(`[data-plan-message="${CSS.escape(message)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [messages, text]);
	let footer = approve || plan.notStarted || (send && (kept > 0 || send.note || send.error));
	let refused = send?.error ?? approve?.error;
	return (
		<section aria-label="Plan" className={cn("flex h-full min-h-0 flex-col overflow-y-auto bg-background text-foreground", className)}>
			<header className="flex shrink-0 flex-col gap-0.5 border-b border-border px-5 pt-3.5 pb-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<h1 id={title} title={plan.title} className="min-w-0 truncate text-base leading-[22px] font-semibold">{plan.title || "Plan"}</h1>
					<PlanBadge state={plan.state} />
				</div>
				{plan.meta && <p className="text-xs leading-4 wrap-anywhere text-(--nv-ink-2)">{plan.meta}</p>}
			</header>
			{/* Ace makes every element unselectable; the plan's words are selectable, its list markers not. In a pane too short for it, a comment box and its buttons still fit, and the whole tab scrolls. */}
			<div
				ref={scroller}
				role="group"
				aria-labelledby={title}
				tabIndex={0}
				className="min-h-36 flex-1 overflow-y-auto px-5 pb-5 select-text [container-type:size] focus-visible:-outline-offset-2 [&_*]:select-text [&_[aria-hidden]]:select-none"
			>
				<div ref={paper} className="relative max-w-170">
					{text !== undefined
						? (
							<PlanDocument
								text={text}
								title={plan.title}
								slots={comments ? commentSlots(comments, composing, () => setComposing(undefined), toWords) : []}
							/>
						)
						: <p role={error ? "alert" : "status"} className={cn("pt-3.5 text-sm leading-[22px] wrap-anywhere", error ? "text-destructive" : "text-(--nv-ink-2)")}>{error ?? "Loading the plan…"}</p>}
					{chip && (
						<CommentChip
							top={chip.top}
							left={chip.left}
							side={chip.side}
							closing={chip.closing}
							onComment={() => {
								target.current = undefined;
								setComposing({ lines: chip.lines, quote: chip.quote, key: Date.now() });
								setChip({ ...chip, closing: true });
								getSelection()?.removeAllRanges();
							}}
							onGone={() => setChip((open) => open?.closing ? undefined : open)}
						/>
					)}
				</div>
			</div>
			{footer && (
				<footer className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-border py-2.5 pr-4 pl-5">
					<p
						role={refused ? "alert" : send?.note ? "status" : undefined}
						className={cn("min-w-0 flex-[1_1_11rem] text-xs leading-4 text-pretty wrap-anywhere empty:hidden", refused ? "text-destructive" : "text-(--nv-ink-2)")}
					>
						{refused ?? send?.note ?? (plan.notStarted && `Not started. ${plan.notStarted}`)}
					</p>
					<div className="ml-auto flex flex-wrap justify-end gap-2">
						{send && kept > 0 && (
							<Button
								ref={leaving(toWords)}
								variant="outline"
								size="lg"
								className="bg-card px-3 text-ui shadow-[0_0_0_1px_rgb(28_26_22/0.14),0_1px_2px_rgb(28_26_22/0.06)] dark:shadow-button-outline"
								disabled={send.sending}
								focusableWhenDisabled
								onKeyDown={pressOnce}
								onClick={() => {
									following.current = true;
									send.onSend();
								}}
							>
								{send.sending ? "Sending…" : `Send ${kept} ${kept === 1 ? "comment" : "comments"}`}
							</Button>
						)}
						{approve && (
							<Button
								ref={leaving(toWords)}
								size="lg"
								className="px-3 text-ui"
								unavailable={approve.blocked ?? null}
								disabled={approve.approving || text === undefined}
								focusableWhenDisabled
								onKeyDown={pressOnce}
								onClick={approve.onApprove}
							>
								{planAction(plan, approve.approving)}
							</Button>
						)}
					</div>
				</footer>
			)}
		</section>
	);
}

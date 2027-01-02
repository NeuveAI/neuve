import { Fragment, type ReactNode, useEffect } from "react";
import { useLocalAtom } from "../../hooks/use-local-atom";
import type { Block } from "../../lib/block";
import { cached, highlight } from "../../lib/highlighter";
import { iconFor } from "../../lib/tool-icon";
import { isStep } from "../../lib/tool-summary";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { RequestDetails } from "../requests/card";
import { Spinner } from "../../ui/spinner";
import { SMALL_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { useToolContext } from "./tool-context";
import {
	agentPreview,
	language,
	isSubagent,
	mark,
	NAME_INDENT,
	record,
	recordHeight,
	RESULT_INSET,
	RESULT_PAD_X,
	RESULT_PAD_Y,
	ROW_GAP,
	ROW_PAD_X,
	rowHeight,
	STEP_TEXT,
	titleFor,
	type ToolData,
} from "./tool-layout";
import { IconChevronRightMicro, IconCircleX } from "../../icons";
import "./tool.css";

type HighlightState = { source: string; lang?: string; html: string };

function ToolView(
	{ data, expanded, parts, height, width }: {
		data: ToolData;
		expanded: boolean;
		parts: Block[];
		height: number;
		width: number;
	},
) {
	let target = useToolContext()?.target;
	return (
		<div
			data-step={data.id}
			className={cn(
				"overflow-hidden rounded-md [--focus-offset:-2px]",
				parts.length > 0 && "bg-muted",
				target !== undefined && isStep(data, target) && "outline-2 outline-ring -outline-offset-2",
			)}
			style={{ blockSize: height }}
		>
			<ToolHeader data={data} expanded={expanded} below={recordHeight(data, width)} />
			{parts.length > 0 && (
				<div
					className="tool-result-expand-in flex flex-col"
					style={{ paddingInline: RESULT_INSET, gap: RESULT_INSET }}
				>
					{parts.map((part, index) => <Fragment key={index}>{part.render(width - RESULT_INSET * 2)}</Fragment>)}
				</div>
			)}
		</div>
	);
}

function ToolLabel({ data, expanded, interactive, below }: { data: ToolData; expanded: boolean; interactive: boolean; below: number }) {
	let Icon = iconFor(isSubagent(data) ? "subagent" : data.name);
	let state = mark(data);
	let said = record(data);
	return (
		<>
			<span className="flex w-full items-center" style={{ blockSize: rowHeight(), gap: ROW_GAP }}>
				<Icon className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1 truncate">{titleFor(data)}</span>
				{said && !below && <span className="shrink-0 font-sans text-xs leading-4.5 text-muted-foreground">{said}</span>}
				{state === "Running" && <Spinner />}
				{state === "Failed" && <IconCircleX className="size-3.5 shrink-0 text-destructive" aria-hidden />}
				<span className="size-3 shrink-0">
					{interactive && (
						<IconChevronRightMicro
							className={cn(
								"size-3 transition-[rotate] duration-200 ease-out motion-reduce:transition-none",
								expanded && "rotate-90",
							)}
						/>
					)}
				</span>
			</span>
			{below > 0 && (
				<span
					className="text-muted-foreground"
					style={{
						font: SMALL_FONT,
						lineHeight: `${SMALL_LINE_HEIGHT}px`,
						marginInlineStart: NAME_INDENT - ROW_PAD_X,
					}}
				>
					{said}
				</span>
			)}
		</>
	);
}

function ToolHeader({ data, expanded, below }: { data: ToolData; expanded: boolean; below: number }) {
	let toggle = useToolContext()?.toggle;
	let interactive = Boolean(
		(data.result || agentPreview(data) || data.images?.length || data.requests?.length) && toggle,
	);
	let words = [titleFor(data, ", "), mark(data), record(data)].filter(Boolean).join(", ");
	let box = {
		className: "flex w-full flex-col text-left text-foreground contain-strict",
		style: { blockSize: rowHeight() + below, paddingInline: ROW_PAD_X, ...STEP_TEXT },
	};
	let label = <ToolLabel data={data} expanded={expanded} interactive={interactive} below={below} />;
	if (!interactive) {
		return (
			<div {...box}>
				{mark(data) && <span className="sr-only">{mark(data)}</span>}
				{label}
			</div>
		);
	}
	return (
		<button
			{...box}
			type="button"
			onClick={() => toggle?.(data.id)}
			aria-expanded={expanded}
			aria-label={words}
			className={cn(box.className, "rounded-md transition-colors duration-150 ease-out", !expanded && "hover:bg-muted")}
		>
			{label}
		</button>
	);
}

function numbered(result: string) {
	let lines = result.split("\n");
	let rows = lines.map(line => line.match(/^(\d+)\.\s?(.*)$/));
	if (rows.some(row => !row)) return null;
	let seen = new Map<string, number>();
	return {
		nums: rows.map(row => {
			let value = row![1]!;
			let key = `${value}-${seen.get(value) || 0}`;
			seen.set(value, (seen.get(value) || 0) + 1);
			return { key, value };
		}),
		source: rows.map(row => row![2]!).join("\n"),
	};
}

/** A step's output, or the last lines a sub-agent wrote. */
function ToolResult({ data, height, clipped }: { data: ToolData; height: number; clipped: boolean }) {
	let result = agentPreview(data) ?? data.result!;
	let nums = numbered(result);
	let source = nums?.source || result;
	let lang = language(data);
	let context = useToolContext();
	let title = titleFor(data);
	let [state, setState] = useLocalAtom<HighlightState | null>(() => {
		let html = cached(source, lang);
		return html ? { source, lang, html } : null;
	});

	// Shiki highlighting is async: render plain text first, then swap in cached HTML when ready.
	useEffect(() => {
		let current = cached(source, lang);
		if (current) {
			setState(prev =>
				sameHighlight(prev, source, lang, current) ? prev : {
					source,
					lang,
					html: current,
				}
			);
			return;
		}

		let cancelled = false;
		highlight(source, lang).then(h => {
			if (cancelled) return;
			setState(prev => sameHighlight(prev, source, lang, h) ? prev : { source, lang, html: h });
		});
		return () => {
			cancelled = true;
		};
	}, [source, lang]);

	return (
		<div
			className="relative tab-4 overflow-hidden rounded-md bg-card text-foreground contain-content"
			style={{ blockSize: height, ...STEP_TEXT }}
		>
			<div
				data-scroller
				className="box-border h-full overflow-x-auto overflow-y-hidden select-text [&_*]:select-text [&_.shiki]:!m-0 [&_.shiki]:!bg-transparent [&_.shiki]:!p-0 [&_.shiki]:!font-[inherit]"
				style={{
					padding: `${RESULT_PAD_Y}px ${RESULT_PAD_X}px`,
					whiteSpace: "pre",
				}}
			>
				<div className={cn(nums && "flex gap-3")}>
					{nums && (
						<div
							className="shrink-0 text-right text-muted-foreground tabular-nums"
							style={{ userSelect: "none" }}
						>
							{nums.nums.map(num => (
								<div key={num.key} style={{ userSelect: "none" }}>{num.value}</div>
							))}
						</div>
					)}
					<div className={cn(nums && "min-w-max")}>
						{state && state.source === source && state.lang === lang
							? <div dangerouslySetInnerHTML={{ __html: state.html }} />
							: source}
					</div>
				</div>
			</div>
			{clipped && (
				<Button
					type="button"
					onClick={() => context?.toggleResult?.(data.id)}
					aria-expanded={false}
					aria-label={`Show full output for ${title}`}
					variant="outline"
					size="sm"
					className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 bg-background font-sans"
				>
					Show more
				</Button>
			)}
		</div>
	);
}

function sameHighlight(
	state: HighlightState | null,
	source: string,
	lang: string | undefined,
	html: string,
) {
	return state?.source === source && state.lang === lang && state.html === html;
}

/** A request's raw input under the same "Details" its card has; the timeline keeps whether it is open. */
function ToolRequestDetails({ id, open, children }: { id: string; open: boolean; children: ReactNode }) {
	let context = useToolContext();
	return <RequestDetails open={open} onToggle={() => context?.toggleResult?.(id)}>{children}</RequestDetails>;
}

export { ToolRequestDetails, ToolResult, ToolView };

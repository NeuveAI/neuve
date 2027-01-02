import { type ReactNode, useEffect } from "react";
import { useLocalAtom } from "../../hooks/use-local-atom";
import type { Block } from "../../lib/block";
import { cached, highlight } from "../../lib/highlighter";
import { iconFor } from "../../lib/tool-icon";
import { isStep } from "../../lib/tool-summary";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { RequestDetails } from "../requests/card";
import { Spinner } from "../../ui/spinner";
import { SMALL_CODE_FONT, SMALL_LINE_HEIGHT } from "./constants";
import { useToolContext } from "./tool-context";
import {
	agentPreview,
	language,
	isSubagent,
	mark,
	record,
	recordHeight,
	RESULT_BORDER,
	rowHeight,
	stepStyle,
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
	let inner = width - RESULT_BORDER * 2;
	return (
		<div
			data-step={data.id}
			className={cn(
				"overflow-hidden [--focus-offset:-2px]",
				data.log ? "rounded-sm" : "rounded-md",
				target !== undefined && isStep(data, target) && "outline-2 outline-ring -outline-offset-2",
			)}
			style={{ blockSize: height }}
		>
			<ToolHeader data={data} expanded={expanded} below={recordHeight(data, width)} />
			{parts.length > 0 && (
				<div
					className={cn(
						"tool-result-expand-in flex flex-col overflow-hidden border border-t-0",
						data.log ? "rounded-b-sm border-edge bg-card" : "rounded-b-md border-border bg-muted",
					)}
				>
					{parts.map((part, index) => (
						<div key={index} className="border-inherit" style={{ borderBlockStartWidth: index && RESULT_BORDER }}>{part.render(inner)}</div>
					))}
				</div>
			)}
		</div>
	);
}

function ToolLabel({ data, expanded, interactive, below }: { data: ToolData; expanded: boolean; interactive: boolean; below: number }) {
	let Icon = iconFor(isSubagent(data) ? "subagent" : data.name);
	let state = mark(data);
	let said = record(data);
	let { gap, icon } = stepStyle(data);
	let denied = data.requests?.some(({ answer }) => answer.startsWith("Denied"));
	let words = cn("font-sans text-xs/4.5 font-medium", denied ? "text-destructive" : "text-foreground");
	let chevron = interactive && (
		<IconChevronRightMicro
			className={cn(
				"size-3 shrink-0 transition-[rotate] duration-200 ease-out motion-reduce:transition-none",
				expanded && "rotate-90",
			)}
		/>
	);
	return (
		<>
			<span className="flex w-full items-center" style={{ blockSize: rowHeight(data) - RESULT_BORDER, gap }}>
				<span className="flex shrink-0" style={{ inlineSize: icon }}>
					{state === "Running" ? <Spinner className="size-full" /> : <Icon className="size-full" />}
				</span>
				<span className="min-w-0 truncate">{titleFor(data)}</span>
				{data.log ? <span className="ml-auto" /> : chevron}
				{said && !below && <span className={cn(words, "shrink-0", data.requests?.length && !data.log && "ml-auto")}>{said}</span>}
				{state === "Failed" && <IconCircleX className="size-3.5 shrink-0" aria-hidden />}
				{data.log && chevron}
			</span>
			{below > 0 && <span className={words} style={{ marginInlineStart: icon + gap }}>{said}</span>}
		</>
	);
}

function ToolHeader({ data, expanded, below }: { data: ToolData; expanded: boolean; below: number }) {
	let toggle = useToolContext()?.toggle;
	let interactive = Boolean(
		(data.result || agentPreview(data) || data.images?.length || data.requests?.length) && toggle,
	);
	let state = mark(data);
	let words = [titleFor(data, ", "), state, record(data)].filter(Boolean).join(", ");
	let { padX, font, line } = stepStyle(data);
	let ended = data.at && !data.unrun
		? `${state === "Failed" ? "Failed" : data.status === "stopped" ? "Stopped" : "Finished"}, ${data.at}`
		: undefined;
	let box = {
		className: cn(
			"flex w-full flex-col border border-b-0 border-transparent text-left contain-strict",
			data.log ? "rounded-sm" : "rounded-md",
			state === "Failed" ? "text-destructive" : data.log || state === "Running" ? "text-foreground" : "text-muted-foreground",
		),
		style: { blockSize: rowHeight(data) + below, paddingInline: padX - RESULT_BORDER, font, lineHeight: `${line}px` },
		title: ended,
	};
	let label = <ToolLabel data={data} expanded={expanded} interactive={interactive} below={below} />;
	if (!interactive) {
		return (
			<div {...box}>
				{state && <span className="sr-only">{state}</span>}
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
			className={cn(
				box.className,
				"transition-colors duration-150 ease-out",
				!expanded
					? state === "Failed" ? "hover:bg-muted" : "hover:bg-muted hover:text-foreground"
					: data.log
					? "rounded-b-none bg-border"
					: "rounded-b-none border-border bg-muted",
			)}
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
	let { resultX, resultY } = stepStyle(data);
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
			className="relative tab-4 overflow-hidden text-foreground contain-content"
			style={{ blockSize: height, font: SMALL_CODE_FONT, lineHeight: `${SMALL_LINE_HEIGHT}px` }}
		>
			<div
				data-scroller
				className="box-border h-full overflow-x-auto overflow-y-hidden select-text [&_*]:select-text [&_.shiki]:!m-0 [&_.shiki]:!bg-transparent [&_.shiki]:!p-0 [&_.shiki]:!font-[inherit]"
				style={{
					padding: `${resultY}px ${resultX}px`,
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

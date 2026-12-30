import { useEffect } from "react";

import { useLocalAtom } from "@ace/ui/local-atom";

import { added, compact, type daily, dollars, exact, type Ledger, type Measure, NO_COUNT, noCount, priceExclusions, scale } from "./routing-data";
import { Status } from "./settings-layout";

const short = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dateLabel = (date: string) => short.format(new Date(`${date}T12:00`));
export type Series = Map<string, { name: string; color: string }>;
type Bars = ReturnType<typeof daily>;

/**
 * Keep the day detail inside the scrollable Settings panel. A hovered detail sits above or below the
 * plot when one side has room, otherwise it overlaps the plot. A pinned detail sits under the dates in
 * space the chart keeps for it, so it covers no control, and is scrolled into view once. A panel too
 * short to show the plot and that space together keeps it in view over the plot, never above the plot
 * while it fits there. A detail over the plot lets the pointer through to the days beneath, and one
 * taller than the panel scrolls. A title that stays over the panel's top takes its scroll padding, which
 * no detail covers.
 */
function placeDetails(detail: HTMLDivElement | null, pinned: boolean) {
	const plot = detail?.parentElement;
	const figure = plot?.parentElement;
	if (!detail || !plot || !figure) return;
	let frame: HTMLElement = plot;
	while (frame.parentElement && getComputedStyle(frame).overflowY === "visible") frame = frame.parentElement;
	const place = () => {
		const bounds = frame.getBoundingClientRect();
		const bar = plot.getBoundingClientRect();
		const top = Math.max(0, bounds.top + (parseFloat(getComputedStyle(frame).scrollPaddingTop) || 0));
		const bottom = Math.min(window.innerHeight, bounds.bottom);
		const room = Math.max(0, bottom - top);
		const height = Math.min(detail.scrollHeight, room);
		const above = bar.top - top;
		const below = bottom - bar.bottom;
		const under = figure.getBoundingClientRect().bottom + GAP;
		const kept = pinned && under + height - bar.top <= room;
		const ceiling = pinned && bottom - Math.max(top, bar.top) >= height ? Math.max(top, bar.top) : top;
		const wanted = pinned ? under : height <= above || (height > below && above >= below) ? bar.top - height : bar.bottom;
		const y = kept ? under : Math.min(Math.max(wanted, ceiling), bottom - height);
		figure.style.marginBottom = pinned ? `${height + 3 * GAP}px` : "";
		detail.style.maxHeight = `${room}px`;
		detail.style.top = `${y - bar.top}px`;
		detail.style.bottom = "auto";
		detail.style.pointerEvents = y + height > bar.top && y < bar.bottom && detail.scrollHeight <= room ? "none" : "";
		detail.style.visibility = !kept && (bar.bottom <= top || bar.top >= bounds.bottom) ? "hidden" : "";
		return kept;
	};
	if (place()) detail.scrollIntoView({ block: "nearest" });
	const sizes = new ResizeObserver(place);
	sizes.observe(frame);
	sizes.observe(detail);
	frame.addEventListener("scroll", place);
	const ends = ["pointerup", "pointercancel"] as const;
	let pressed = false;
	const press = (event: Event) => { pressed = event.type === "pointerdown"; };
	for (const type of ["pointerdown", ...ends]) document.addEventListener(type, press, true);
	return () => {
		sizes.disconnect();
		frame.removeEventListener("scroll", place);
		for (const type of ["pointerdown", ...ends]) document.removeEventListener(type, press, true);
		if (!pinned) return;
		// A press elsewhere closes the detail. Its space stays until the press ends, so the pressed control
		// stays under the pointer. A detail shown again by then keeps the space as it places itself.
		const release = () => {
			for (const type of ends) document.removeEventListener(type, release);
			if (!plot.querySelector("time")) figure.style.marginBottom = "";
		};
		if (pressed) for (const type of ends) document.addEventListener(type, release);
		else requestAnimationFrame(release);
	};
}

/** The pixels between the dates and a pinned detail. */
const GAP = 8;
const placeHovered = (detail: HTMLDivElement | null) => placeDetails(detail, false);
const placePinned = (detail: HTMLDivElement | null) => placeDetails(detail, true);

/** One tab stop for the entire calendar. The selection follows the pointer until pinned or dismissed. */
export function Chart({ bars, lines, series, measure, highlight }: {
	bars: Bars;
	lines: Ledger[];
	series: Series;
	measure: Measure;
	highlight?: string;
}) {
	const [cursor, setCursor] = useLocalAtom<{ index: number; pinned?: boolean } | undefined>(() => undefined);
	const last = bars.length - 1;
	const index = Math.min(cursor?.index ?? last, last);
	const bar = bars[index]!;
	const cost = measure === "cost";
	const peak = Math.max(...bars.map((bar) => bar.total));
	const visible = !!cursor && peak > 0;
	const { max, labels } = scale(peak, measure);
	const average = added(bars.map((bar) => bar.total), measure) / bars.length;
	const format = (v: number) => cost ? dollars(v) : compact.format(v);
	const value = (v: number) => cost ? dollars(v) : `${exact.format(v)} tokens`;
	const focused = highlight && bars.some(({ values }) => values.has(highlight)) ? highlight : undefined;

	useEffect(() => {
		if (!visible) return;
		// The pointer can be over a day while keyboard focus is still elsewhere in Settings.
		const dismiss = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			setCursor(undefined);
		};
		document.addEventListener("keydown", dismiss, true);
		return () => document.removeEventListener("keydown", dismiss, true);
	}, [visible]);

	if (!peak) {
		const priced = bars.some(({ sum }) => sum.reportedRecords + sum.estimatedRecords > 0);
		return (
			<div className="grid h-36 place-items-center rounded-lg bg-muted/40 p-3 text-center">
				<Status>
					{!cost ? "No call in this selection recorded tokens."
						: !priced ? "No call in this selection has a price."
						: `Every priced call in this selection cost ${dollars(0)}.`}
				</Status>
			</div>
		);
	}

	const { sum } = bar;
	const total = !sum.records ? "No activity"
		: cost && !sum.reportedRecords && !sum.estimatedRecords ? (sum.unpricedRecords ? "Unpriced" : "Plan")
		: !cost && noCount(sum.records, sum.unmeasured) ? NO_COUNT
		: value(bar.total);
	const notes = [
		priceExclusions(sum).text,
		sum.partial && `${sum.partial} incomplete`,
	].filter(Boolean).join(" · ");
	const details = lines.flatMap(({ key }) => {
		const amount = bar.values.get(key);
		return amount ? [{ ...series.get(key)!, key, amount }] : [];
	});
	const shown = details.slice(0, 5);
	const rest = added(details.slice(5).map((item) => item.amount), measure);
	const date = dateLabel(bar.date);
	const position = (i: number) => `${100 * (i + 0.5) / bars.length}%`;
	const width = bars.length === 7 ? "w-1/2 max-w-7" : bars.length === 30 ? "w-1/2 max-w-3" : "w-2/3 max-w-1";
	return (
		<figure
			className="relative pt-1.5 text-xs text-muted-foreground"
			style={{ paddingRight: `max(2.75rem, ${Math.max(...labels.map((label) => label.length))}ch + 0.5rem)` }}
		>
			<div
				tabIndex={0}
				role="slider"
				aria-label={cost ? "Priced cost per day" : "Tokens per day"}
				aria-valuemin={1}
				aria-valuemax={bars.length}
				aria-valuenow={index + 1}
				aria-valuetext={[date, total, ...shown.map(({ name, amount }) => `${name} ${value(amount)}`), rest && `Other models ${value(rest)}`, notes].filter(Boolean).join(", ")}
				onFocus={(event) => {
					if (event.currentTarget.matches(":focus-visible")) setCursor({ index, pinned: true });
				}}
				onBlur={() => setCursor(undefined)}
				onPointerLeave={() => { if (!cursor?.pinned) setCursor(undefined); }}
				onKeyDown={(event) => {
					if (event.metaKey || event.altKey || event.ctrlKey) return;
					const next: Record<string, number> = {
						ArrowLeft: index - 1,
						ArrowDown: index - 1,
						ArrowRight: index + 1,
						ArrowUp: index + 1,
						Home: 0,
						End: last,
					};
					const day = next[event.key];
					if (day === undefined) return;
					event.preventDefault();
					setCursor({ index: Math.max(0, Math.min(last, day)), pinned: true });
				}}
				className="relative flex h-28 cursor-crosshair touch-pan-y "
			>
				{[0, 50, 100].map((level, i) => (
					<div key={level} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-border/70" style={{ bottom: `${level}%` }}>
						<span className="absolute top-0 left-full -translate-y-1/2 pl-2 whitespace-nowrap">{labels[i]}</span>
					</div>
				))}
				{bars.map((day, i) => {
					const hot = visible && i === index;
					return (
						<div
							key={day.date}
							aria-hidden
							onPointerEnter={(event) => {
								if (!cursor?.pinned && event.pointerType !== "touch") setCursor({ index: i });
							}}
							onClick={() => setCursor(cursor?.pinned && i === index ? undefined : { index: i, pinned: true })}
							className={`relative flex h-full min-w-0 flex-1 items-end justify-center ${hot ? "bg-foreground/[0.06]" : ""}`}
						>
							{day.total > 0 ? (
								<div
									className={`flex min-h-px flex-col-reverse overflow-hidden ${width}`}
									style={{ height: `${100 * day.total / max}%` }}
								>
									{lines.map(({ key }) => {
										const amount = day.values.get(key);
										if (!amount) return null;
										return (
											<span
												key={key}
												data-series={key}
												className="block w-full shrink-0 transition-opacity duration-150 motion-reduce:transition-none"
												style={{
													height: `${100 * amount / day.total}%`,
													backgroundColor: series.get(key)!.color,
													opacity: focused && focused !== key ? 0.2 : 1,
													boxShadow: amount / max > 0.04 ? "inset 0 1px var(--popover)" : undefined,
													outline: focused === key && amount / max < 1 / 112 ? `1px solid ${series.get(key)!.color}` : undefined,
													zIndex: focused === key ? 1 : undefined,
												}}
											/>
										);
									})}
								</div>
							) : day.sum.records > 0 && <span className={`h-0.5 bg-muted-foreground ${width}`} />}
						</div>
					);
				})}
				<span
					aria-hidden
					className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/50"
					style={{ bottom: `${100 * average / max}%` }}
				/>
				{visible && (
					<div
						aria-hidden
						ref={cursor?.pinned ? placePinned : placeHovered}
						className="absolute bottom-full z-10 flex w-56 max-w-full -translate-x-1/2 cursor-default flex-col gap-1.5 overflow-y-auto overscroll-contain rounded-lg bg-popover p-3 text-xs text-popover-foreground shadow-popover"
						style={{ left: `clamp(min(7rem, 50%), ${position(index)}, max(100% - 7rem, 50%))` }}
					>
						<div className="flex flex-wrap justify-between gap-1 font-medium">
							<time dateTime={bar.date}>{date}</time><span>{total}</span>
						</div>
						{shown.map(({ key, name, color, amount }) => (
							<div key={key} className="flex items-center gap-1.5">
								<span data-series={key} className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
								<span className="mr-auto truncate text-muted-foreground">{name}</span>
								<span>{format(amount)}</span>
							</div>
						))}
						{rest > 0 && <div className="flex justify-between"><span>Other models</span><span>{format(rest)}</span></div>}
						{notes && <p className="text-xs text-muted-foreground">{notes}</p>}
					</div>
				)}
			</div>
			<figcaption className="relative mt-2 flex justify-between" aria-hidden>
				<span>{dateLabel(bars[0]!.date)}</span>
				{[1, 2].map((tick) => {
					const i = Math.round(tick * last / 3);
					return (
						<span key={i} style={{ left: position(i) }} className="absolute hidden -translate-x-1/2 @xs:block">
							{dateLabel(bars[i]!.date)}
						</span>
					);
				})}
				<span>Today</span>
			</figcaption>
		</figure>
	);
}

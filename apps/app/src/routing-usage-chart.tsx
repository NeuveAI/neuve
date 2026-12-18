import { useEffect, useState } from "react";

import { added, compact, type daily, dollars, exact, type Ledger, type Measure, NO_COUNT, noCount, priceExclusions } from "./routing-data";
import { Status } from "./settings-layout";

const short = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dateLabel = (date: string) => short.format(new Date(`${date}T12:00`));
export type Series = Map<string, { name: string; color: string }>;
type Bars = ReturnType<typeof daily>;

/** The first round tick that covers the peak. Scale sub-cent charges before formatting. */
function ceiling(max: number) {
	const unit = 10 ** Math.floor(Math.log10(max));
	return [1, 2, 2.5, 5, 10].find((n) => n * unit >= max)! * unit;
}

/**
 * Keep the day detail inside the scrollable Settings panel, even when the chart is pinned.
 * It sits above or below the plot when one side has room, otherwise it overlaps the plot and lets
 * the pointer through to the days beneath. A detail taller than the panel scrolls.
 */
function placeDetails(detail: HTMLDivElement | null) {
	const plot = detail?.parentElement;
	if (!detail || !plot) return;
	let frame: HTMLElement = plot;
	while (frame.parentElement && getComputedStyle(frame).overflowY === "visible") frame = frame.parentElement;
	const place = () => {
		const bounds = frame.getBoundingClientRect();
		const bar = plot.getBoundingClientRect();
		const top = Math.max(0, bounds.top);
		const bottom = Math.min(window.innerHeight, bounds.bottom);
		const room = Math.max(0, bottom - top);
		const height = Math.min(detail.scrollHeight, room);
		const above = bar.top - top;
		const below = bottom - bar.bottom;
		const wanted = height <= above || (height > below && above >= below) ? bar.top - height : bar.bottom;
		const y = Math.min(Math.max(wanted, top), bottom - height);
		detail.style.maxHeight = `${room}px`;
		detail.style.top = `${y - bar.top}px`;
		detail.style.bottom = "auto";
		detail.style.pointerEvents = y + height > bar.top && y < bar.bottom && detail.scrollHeight <= room ? "none" : "";
		detail.style.visibility = bar.bottom <= bounds.top || bar.top >= bounds.bottom ? "hidden" : "";
	};
	place();
	const sizes = new ResizeObserver(place);
	sizes.observe(frame);
	sizes.observe(detail);
	frame.addEventListener("scroll", place);
	return () => {
		sizes.disconnect();
		frame.removeEventListener("scroll", place);
	};
}

/** One tab stop for the entire calendar. The selection follows the pointer until pinned or dismissed. */
export function Chart({ bars, lines, series, measure, highlight }: {
	bars: Bars;
	lines: Ledger[];
	series: Series;
	measure: Measure;
	highlight?: string;
}) {
	const [cursor, setCursor] = useState<{ index: number; pinned?: boolean }>();
	const last = bars.length - 1;
	const index = Math.min(cursor?.index ?? last, last);
	const bar = bars[index]!;
	const cost = measure === "cost";
	const peak = Math.max(...bars.map((bar) => bar.total));
	const visible = !!cursor && peak > 0;
	const max = ceiling(peak || 1);
	const average = added(bars.map((bar) => bar.total), measure) / bars.length;
	const format = (v: number) => cost ? dollars(v) : compact.format(v);
	const value = (v: number) => cost ? dollars(v) : `${exact.format(v)} tokens`;
	const axis = (v: number) => cost && v < 1 && v > 0 ? dollars(v) : `${cost ? "$" : ""}${compact.format(v)}`;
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
		<figure className="relative pt-1.5 pr-11 text-[11px] text-muted-foreground">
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
				className="relative flex h-28 cursor-crosshair touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
			>
				{[0, 50, 100].map((level) => (
					<div key={level} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-border/70" style={{ bottom: `${level}%` }}>
						<span className="absolute top-0 left-full -translate-y-1/2 pl-2 whitespace-nowrap">{axis(max * level / 100)}</span>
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
									className={`flex min-h-px flex-col-reverse overflow-hidden rounded-t-[2px] ${width}`}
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
						ref={placeDetails}
						className="absolute bottom-full z-10 flex w-56 max-w-full -translate-x-1/2 cursor-default flex-col gap-1.5 overflow-y-auto overscroll-contain rounded-lg bg-popover p-3 text-xs text-popover-foreground shadow-popover"
						style={{ left: `clamp(min(7rem, 50%), ${position(index)}, max(100% - 7rem, 50%))` }}
					>
						<div className="flex flex-wrap justify-between gap-1 font-medium">
							<time dateTime={bar.date}>{date}</time><span>{total}</span>
						</div>
						{shown.map(({ key, name, color, amount }) => (
							<div key={key} className="flex items-center gap-1.5">
								<span data-series={key} className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color }} />
								<span className="mr-auto truncate text-muted-foreground">{name}</span>
								<span>{format(amount)}</span>
							</div>
						))}
						{rest > 0 && <div className="flex justify-between"><span>Other models</span><span>{format(rest)}</span></div>}
						{notes && <p className="text-[11px] text-muted-foreground">{notes}</p>}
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

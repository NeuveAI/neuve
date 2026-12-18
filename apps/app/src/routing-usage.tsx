import { useId, useMemo, useState } from "react";

import { Button, Popover, PopoverPopup, PopoverPortal, PopoverPositioner, PopoverTrigger } from "@ace/ui";
import { IconChevronRight, IconListFilter, IconRotate, IconX } from "@ace/ui/icons";
import type { RouteDecision, RoutingModel, RoutingUsage, RoutingUsageRow } from "@ace/host/protocol";

import {
	choices,
	compact,
	costHeadline,
	costText,
	counted,
	daily,
	decisionLines,
	dollars,
	exact,
	filterRows,
	ledger,
	type Ledger,
	type Measure,
	modelName,
	NO_COUNT,
	noCount,
	type Period,
	priceExclusions,
	tokens,
	unmeasured,
	totalCost,
	type Totals,
	totals,
	type UsageFilter,
	WORK,
} from "./routing-data";
import { Chart, type Series } from "./routing-usage-chart";
import { Problem, Segmented, Select, Status } from "./settings-layout";

const stamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const PERIODS: Period[] = [7, 30, 90];
const MEASURES: { value: Measure; label: string }[] = [
	{ value: "tokens", label: "Tokens" },
	{ value: "cost", label: "Cost" },
];
const EMPTY: UsageFilter = { period: 7, work: "", workspace: "", model: "", account: "" };
const NO_ROWS: RoutingUsageRow[] = [];
const NO_GAPS: Gap[] = [];

type Gap = RoutingUsage["gaps"][number];

/** A workspace's own warnings and every report-wide one, or all of them when no workspace is chosen. */
const gapsFor = (gaps: readonly Gap[], workspace: string) =>
	workspace ? gaps.filter((gap) => gap.workspace === undefined || gap.workspace === workspace) : gaps;

// Use the theme colours first, then fill the gaps between their hues for larger reports.
const INKS = [
	"var(--nv-syn-kw)",
	"var(--nv-warn)",
	"var(--nv-agt)",
	"var(--nv-del-fg)",
	"var(--nv-syn-fn)",
	"color-mix(in oklch, var(--nv-agt), var(--nv-syn-fn))",
	"color-mix(in oklch, var(--nv-syn-fn), var(--nv-syn-kw))",
	"color-mix(in oklch, var(--nv-warn), var(--nv-agt))",
];

/** Start the golden-angle sequence after the theme colours. Alternating lightness keeps
 * similar hues apart while maintaining contrast against both Settings backgrounds. */
function overflowInk(index: number) {
	return `oklch(from var(--nv-syn-fn) ${index % 2 ? 0.58 : 0.64} c ${(index * 137.508) % 360})`;
}

/** Assign colours by first use across the whole report before sorting or filtering it. */
function seriesFor(options: ReturnType<typeof choices>, models: readonly RoutingModel[]) {
	const labels = options.models.map(([key, model]) => [key, modelName(model, models), model.provider] as const);
	return new Map(labels.map(([key, label, provider], i) => {
		const name = labels.some(([other, title]) => key !== other && label === title) ? `${label} · ${provider}` : label;
		const color = INKS[i] ?? overflowInk(i - INKS.length);
		return [key, { name, color }];
	}));
}

/**
 * The host owns the report. Filtering, display and drill-down use the same local selection.
 * While `offline`, the last report and filters stay and nothing can be asked again.
 */
export function UsageView({ usage, error, busy, offline, reload, models, onConnect, now, initialPeriod = 7 }: {
	usage?: RoutingUsage;
	error?: string;
	busy?: boolean;
	offline?: boolean;
	reload: () => void;
	models: readonly RoutingModel[];
	onConnect?: () => void;
	now?: number;
	initialPeriod?: Period;
}) {
	const [filter, setFilter] = useState<UsageFilter>({ ...EMPTY, period: initialPeriod });
	const [measure, setMeasure] = useState<Measure>("tokens");
	const [focus, setFocus] = useState<string>();
	const [open, setOpen] = useState<string>();
	const [all, setAll] = useState(false);
	const id = useId();
	const rows = usage?.rows ?? NO_ROWS;
	const today = new Date(now ?? Date.now()).setHours(0, 0, 0, 0);
	const options = useMemo(() => choices(rows), [rows]);
	const series = useMemo(() => seriesFor(options, models), [options, models]);
	const shown = useMemo(() => filterRows(rows, filter, today), [rows, filter, today]);
	const gaps = useMemo(() => gapsFor(usage?.gaps ?? NO_GAPS, filter.workspace), [usage?.gaps, filter.workspace]);
	const sum = useMemo(() => totals(shown), [shown]);
	const lines = useMemo(() => ledger(shown, measure), [shown, measure]);
	const bars = useMemo(() => daily(shown, measure, filter.period, today), [shown, measure, filter.period, today]);
	// The chart highlights only a model whose row is on screen.
	const visible = all ? lines : lines.slice(0, 5);
	const highlight = [focus, open].find((key) => visible.some((line) => line.key === key));
	const reset = () => setFilter({ ...EMPTY, period: filter.period });
	const filters = [
		{ key: "work", label: "Work", all: "All work", values: options.work.map((key) => [key, WORK[key]]) },
		{ key: "workspace", label: "Workspace", all: "All workspaces", values: options.workspaces.map((key) => [key, key]) },
		{ key: "model", label: "Model", all: "All models", values: [...series].map(([key, item]) => [key, item.name]) },
		{ key: "account", label: "Account", all: "All accounts", values: options.accounts.map((key) => [key, key]) },
	] as const;
	const applied = filters.filter(({ key }) => filter[key]);
	const refresh = busy ? "Refreshing…" : "Refresh";

	if (!usage) {
		return (
			<div className="flex w-full flex-col items-start gap-2">
				{busy && <Status>Loading…</Status>}
				{error && <Problem>{error}</Problem>}
				{error && <Button variant="outline" disabled={busy || offline} onClick={reload}>Try again</Button>}
			</div>
		);
	}

	if (!rows.length) {
		return (
			<div className="flex w-full flex-col items-start gap-3 rounded-lg border border-dashed border-border p-5">
				<h3 className="text-sm font-medium">No usage recorded yet</h3>
				<div className="flex flex-wrap gap-2">
					{onConnect && <Button onClick={onConnect}>Connect a server</Button>}
					<Button variant="ghost" disabled={busy || offline} onClick={reload}>{refresh}</Button>
				</div>
				{error && <Problem>{error}</Problem>}
				<Gaps gaps={usage.gaps} />
			</div>
		);
	}

	return (
		<>
			<div className="flex max-w-full items-center gap-1.5 @max-md:w-full" role="group" aria-label="Filter usage">
				<Select
					aria-label="Period"
					value={filter.period}
					className="min-w-0 @max-md:h-8 @max-md:flex-1"
					onChange={(event) => setFilter({ ...filter, period: Number(event.target.value) as Period })}
				>
					{PERIODS.map((period) => <option key={period} value={period}>Last {period} days</option>)}
				</Select>
				<Popover>
					<PopoverTrigger render={<Button variant="outline" className="gap-1.5 border border-input bg-background font-normal shadow-none @max-md:h-8" />}>
						<IconListFilter aria-hidden />
						Filter{applied.length > 0 && ` · ${applied.length}`}
					</PopoverTrigger>
					<PopoverPortal>
						<PopoverPositioner className="isolate z-50" align="end" sideOffset={6} collisionPadding={12}>
							<PopoverPopup className="flex max-h-(--available-height) w-64 max-w-[calc(100vw-24px)] flex-col gap-3 overflow-y-auto overscroll-contain p-3" aria-label="Usage filters">
								{filters.map(({ key, label, all, values }) => {
									const value = filter[key];
									if (!value && (key === "workspace" ? values.length < 2 : !values.length)) return null;
									return (
										<label key={key} className="flex flex-col gap-1 text-xs text-muted-foreground">
											{label}
											<Select
												aria-label={label}
												value={value}
												onChange={(e) => setFilter({ ...filter, [key]: e.target.value })}
											>
												<option value="">{all}</option>
												{value && !values.some(([id]) => id === value) && <option value={value}>{value}</option>}
												{values.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
											</Select>
										</label>
									);
								})}
								<Button variant="ghost" size="sm" disabled={!applied.length} onClick={reset}>Clear filters</Button>
							</PopoverPopup>
						</PopoverPositioner>
					</PopoverPortal>
				</Popover>
				<Button variant="ghost" size="icon" className="@max-md:size-8" aria-label={refresh} title={refresh} disabled={busy || offline} onClick={reload}>
					<IconRotate aria-hidden className={busy ? "motion-safe:animate-spin" : ""} />
				</Button>
			</div>
			<div className="w-full min-w-0 text-xs tabular-nums">
				{applied.length > 0 && (
					<div className="mb-4 flex flex-wrap gap-1.5">
						{applied.map(({ key, label, values }) => {
							const value = values.find(([id]) => id === filter[key])?.[1] ?? filter[key];
							return (
								<Button
									key={key}
									size="sm"
									variant="ghost"
									aria-label={`Remove ${label} filter, ${value}`}
									className="max-w-full gap-1.5 bg-muted"
									onClick={() => setFilter({ ...filter, [key]: "" })}
								>
									<span className="truncate">{value}</span><IconX aria-hidden />
								</Button>
							);
						})}
					</div>
				)}
				{error && <Problem>{error}</Problem>}
				{shown.length ? (
					<>
						<Summary sum={sum} gaps={gaps} />
						<div className="my-4">
							<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
								<Segmented aria-labelledby={id} value={measure} options={MEASURES} onChange={setMeasure} />
								<span id={id} hidden>Measure</span>
								{(measure === "tokens" ? !noCount(sum.records, sum.unmeasured) : !!(sum.reportedRecords + sum.estimatedRecords)) && (
									<span className="text-muted-foreground">
										{measure === "tokens"
											? compact.format(sum.tokens / filter.period)
											: dollars(sum.cost / filter.period)} daily average
									</span>
								)}
							</div>
							<Chart bars={bars} lines={lines} series={series} measure={measure} highlight={highlight} />
						</div>
						<Ledgers
							lines={visible}
							count={lines.length}
							all={all}
							setAll={setAll}
							series={series}
							measure={measure}
							open={open}
							setOpen={setOpen}
							setFocus={setFocus}
						/>
					</>
				) : (
					<div className="flex flex-wrap items-center gap-3">
						<Status>
							{applied.length ? "Nothing matches these filters." : `Nothing ran in the last ${filter.period} days.`}
						</Status>
						{applied.length
							? <Button variant="ghost" size="sm" onClick={reset}>Clear filters</Button>
							: filter.period < 90 && <Button variant="ghost" size="sm" onClick={() => setFilter({ ...filter, period: 90 })}>Show 90 days</Button>}
						<Gaps gaps={gaps} />
					</div>
				)}
			</div>
		</>
	);
}

/** Each kind of token, shown only when some record reported a count. */
function TokenCounts({ sum }: { sum: Totals }) {
	if (noCount(sum.records, sum.unmeasured)) return null;
	return (
		<dl className="grid grid-cols-2 gap-3 @md:grid-cols-4">
			{([
				["Input", sum.input],
				["Cache read", sum.cacheRead],
				["Cache write", sum.cacheWrite],
				["Output", sum.output],
			] as const).map(([label, value]) => (
				<div key={label}>
					<dt className="text-muted-foreground">{label}</dt>
					<dd className="mt-1 font-medium">{exact.format(value)}</dd>
				</div>
			))}
		</dl>
	);
}

/** Show what the dollar figure prices, including failures without tokens and records without counts. */
function Summary({ sum, gaps }: { sum: Totals; gaps: readonly Gap[] }) {
	const [expanded, setExpanded] = useState(false);
	const headline = costHeadline(sum);
	const covered = sum.tokens - sum.subscription - sum.unpriced;
	const priced = sum.reportedRecords + sum.estimatedRecords;
	const coverage = sum.tokens ? (100 * covered) / sum.tokens : 0;
	const percent = coverage > 0 && coverage < 1 ? "<1" : coverage > 99 && coverage < 100 ? ">99" : Math.round(coverage);
	const kind = sum.estimatedRecords
		? sum.reportedRecords ? "Reported and estimated" : "Estimated from rates"
		: "Reported by providers";
	const { planLabel, unknownLabel, text: excluded } = priceExclusions(sum);
	const unknown = noCount(sum.records, sum.unmeasured);
	const counts = (value: number, records: number, missing: number) =>
		noCount(records, missing) ? NO_COUNT : `${exact.format(value)} tokens`;
	return (
		<section aria-label="Usage summary">
			<div className="grid gap-x-4 gap-y-3 text-muted-foreground @md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]" aria-live="polite">
				<div className="flex flex-col gap-1">
					<p>Tokens</p>
					<p className="text-2xl font-semibold tracking-tight text-foreground" title={unknown ? undefined : exact.format(sum.tokens)}>
						{unknown ? NO_COUNT : sum.tokens >= 1_000_000 ? compact.format(sum.tokens) : exact.format(sum.tokens)}
					</p>
					<p>{counted(sum).text}</p>
					{!!sum.partial && <p className="text-warning-strong">{exact.format(sum.partial)} incomplete {sum.partial === 1 ? "record" : "records"}</p>}
				</div>
				<div className="flex min-w-0 flex-col gap-1 @md:col-start-2 @md:row-span-2 @md:row-start-1">
					<p>{headline.label}</p>
					<div className="flex flex-wrap items-baseline gap-x-2">
						<p className="text-2xl font-semibold tracking-tight break-all text-foreground">{headline.value}</p>
						{!!priced && !!sum.tokens && coverage < 100 && <span>{percent}% of tokens priced</span>}
					</div>
					{!!priced && <p>{kind}{!!covered && !!excluded && ` · ${compact.format(covered)} tokens`}</p>}
					{excluded && <p>{excluded}</p>}
				</div>
				<button
					type="button"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
					className="flex min-h-6 w-fit flex-wrap items-center gap-x-1.5 rounded text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring @md:col-start-1 @md:row-start-2 @md:-mt-3"
				>
					Breakdown
					{gaps.length > 0 && (
						<span className="flex items-center gap-1.5 text-muted-foreground">
							<span className="size-1.5 rounded-full bg-(--nv-warn)" aria-hidden />
							{gaps.length} coverage {gaps.length === 1 ? "gap" : "gaps"}
						</span>
					)}
					<IconChevronRight aria-hidden className={`size-3 ${expanded ? "rotate-90" : ""}`} />
				</button>
			</div>
			{expanded && (
				<div className="mt-2 flex flex-col gap-3 rounded-lg bg-muted/50 p-3">
					{!unknown && <p className="font-medium">{exact.format(sum.tokens)} tokens</p>}
					<TokenCounts sum={sum} />
					<dl className="flex flex-col gap-1.5 border-t border-border pt-3">
						{!!sum.reportedRecords && <div className="flex justify-between gap-2"><dt>Reported by providers</dt><dd>{dollars(sum.reported)}</dd></div>}
						{!!sum.estimatedRecords && <div className="flex justify-between gap-2"><dt>Estimated from rates</dt><dd>{dollars(sum.estimated)}</dd></div>}
						{!!sum.subscriptionRecords && <div className="flex justify-between gap-2"><dt>{planLabel}</dt><dd>{counts(sum.subscription, sum.subscriptionRecords, sum.subscriptionUnmeasured)}</dd></div>}
						{!!sum.unpricedRecords && <div className="flex justify-between gap-2"><dt>{unknownLabel}</dt><dd>{counts(sum.unpriced, sum.unpricedRecords, sum.unpricedUnmeasured)}</dd></div>}
					</dl>
					{!!sum.uncounted && <p>{exact.format(sum.uncounted)} {sum.uncounted === 1 ? "record" : "records"} without a call count</p>}
					<Gaps gaps={gaps} />
				</div>
			)}
		</section>
	);
}

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 @md:grid-cols-[minmax(0,1fr)_3.5rem_4rem_6rem]";

/** The visible model rows, `lines`, out of `count`, with the control that shows all or the first five. */
function Ledgers({ lines, count, all, setAll, series, measure, open, setOpen, setFocus }: {
	lines: Ledger[];
	count: number;
	all: boolean;
	setAll: (all: boolean) => void;
	series: Series;
	measure: Measure;
	open?: string;
	setOpen: (key?: string) => void;
	setFocus: (key?: string) => void;
}) {
	const value = (sum: Totals) => measure === "tokens" ? sum.tokens : sum.cost;
	const largest = value(lines[0]!.totals);
	return (
		<section aria-label="Usage by model" className="flex flex-col">
			<div className={`${COLUMNS} border-b border-border pb-1.5 text-[11px] text-muted-foreground`}>
				<span className="pl-5">Model</span>
				<span className="hidden @md:block" />
				<span className="text-right">Tokens<span className="@md:hidden"> / Cost</span></span>
				<span className="hidden text-right @md:block">Cost</span>
			</div>
			{lines.map(({ key, rows, accounts, totals: sum }) => {
				const expanded = open === key;
				const { name, color } = series.get(key)!;
				const price = totalCost(sum, dollars);
				const priceNote = [
					sum.estimatedRecords && (sum.reportedRecords ? "Reported and estimated" : "Estimated from rates"),
					price.endsWith("+") && "Some records are incomplete or have no price",
				].filter(Boolean).join(" · ");
				const amount = value(sum);
				const stats = [counted(sum).text, sum.partial && `${sum.partial} incomplete`].filter(Boolean).join(" · ");
				return (
					<div key={key} className="border-b border-border/70">
						<button
							type="button"
							aria-expanded={expanded}
							onClick={() => setOpen(expanded ? undefined : key)}
							onPointerEnter={(event) => { if (event.pointerType !== "touch") setFocus(key); }}
							onPointerLeave={() => setFocus()}
							onFocus={(event) => { if (event.target.matches(":focus-visible")) setFocus(key); }}
							onBlur={() => setFocus()}
							className={`${COLUMNS} group min-h-11 w-full py-1 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 @md:min-h-[35px]`}
						>
							<span className="row-span-2 flex min-w-0 items-center gap-2 @md:row-span-1">
								<IconChevronRight aria-hidden className={`size-3 shrink-0 text-muted-foreground group-hover:text-foreground ${expanded ? "rotate-90" : ""}`} />
								<span aria-hidden data-series={key} className="size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color }} />
								<span className="flex min-w-0 flex-col gap-x-2 @lg:flex-row @lg:items-baseline">
									<span className="truncate text-[13px] font-medium" title={name}>{name}</span>
									<span className="shrink-0 text-muted-foreground">{stats}</span>
								</span>
							</span>
							<span aria-hidden className="hidden @md:block">
								{!!amount && (
									<span className="ml-auto block h-[3px] min-w-px rounded-full" style={{ backgroundColor: color, width: `${100 * amount / largest}%` }} />
								)}
							</span>
							{noCount(sum.records, sum.unmeasured)
								? <span className="text-right" title={NO_COUNT}><span aria-hidden>—</span><span className="sr-only">{NO_COUNT}</span></span>
								: <span className="text-right" title={exact.format(sum.tokens)}>{compact.format(sum.tokens)}</span>}
							<span
								className={`text-right ${sum.reportedRecords || sum.estimatedRecords ? "" : "text-muted-foreground"}`}
								title={priceNote || undefined}
							>
								{price}
							</span>
						</button>
						{expanded && (
							<div className="mb-2 flex flex-col gap-3 rounded-md bg-muted/50 p-3 [overflow-wrap:anywhere]">
								<p>{[name, ...accounts].join(" · ")}</p>
								<TokenCounts sum={sum} />
								<Calls rows={rows} />
							</div>
						)}
					</div>
				);
			})}
			{count > 5 && (
				<Button variant="ghost" className="mt-2 self-start" onClick={() => setAll(!all)}>
					{all ? "Show fewer models" : `Show all ${count} models`}
				</Button>
			)}
		</section>
	);
}

const PAGE = 12;

/** A route's records, newest first, each with its call count when not one and why it ran there when the host recorded a decision. */
function Calls({ rows }: { rows: RoutingUsageRow[] }) {
	const [count, setCount] = useState(PAGE);
	return (
		<ul className="flex flex-col divide-y divide-border/60 border-t border-border">
			{rows.slice(0, count).map((row, index) => (
				<li key={`${row.at}-${index}`} className="flex flex-col gap-1 py-2">
					<div className="flex flex-wrap items-baseline gap-x-2">
						<time dateTime={row.at} className="tabular-nums text-muted-foreground">{stamp.format(new Date(row.at))}</time>
						<span className="min-w-0 text-foreground">{row.label}</span>
						<span className="text-muted-foreground">{WORK[row.work]} · {row.workspace}</span>
						<span className="ml-auto tabular-nums">
							{unmeasured(row) ? NO_COUNT : exact.format(tokens(row))} · {costText(row, dollars)}
						</span>
					</div>
					{(row.partial || row.actualModel || (row.calls !== null && row.calls !== 1)) && (
						<p className="text-muted-foreground">
							{[
								row.calls !== null && row.calls !== 1 && `${exact.format(row.calls)} calls`,
								row.partial && "Incomplete record",
								row.actualModel && `Served as ${row.actualModel}`,
							]
								.filter(Boolean)
								.join(" · ")}
						</p>
					)}
					{row.decision && <DecisionLine decision={row.decision} />}
				</li>
			))}
			{rows.length > count && (
				<li>
					<Button variant="ghost" size="sm" onClick={() => setCount((value) => value + PAGE * 4)}>
						Show more ({exact.format(rows.length - count)})
					</Button>
				</li>
			)}
		</ul>
	);
}

/** Why a call ran where it did, each fact once. */
function DecisionLine({ decision }: { decision: RouteDecision }) {
	const { source, reason } = decisionLines(decision);
	const cause = decision.source === "hold" ? ["On hold", source].filter(Boolean).join(" · ") : source;
	return (
		<p className="text-muted-foreground">
			<span className="text-foreground">{cause}</span>
			{reason && ` · ${reason}`}
		</p>
	);
}

/** Each warning with the workspace that reported it, when it has one. */
function Gaps({ gaps }: { gaps: readonly Gap[] }) {
	if (!gaps.length) return null;
	return (
		<section aria-label="Coverage gaps" className="flex flex-col gap-1">
			<h4 className="text-xs font-medium">Coverage gaps</h4>
			<ul className="flex flex-col gap-0.5 text-xs/relaxed text-muted-foreground">
				{gaps.map((gap, index) => (
					<li key={index}>{gap.workspace === undefined ? gap.message : `${gap.workspace} · ${gap.message}`}</li>
				))}
			</ul>
		</section>
	);
}

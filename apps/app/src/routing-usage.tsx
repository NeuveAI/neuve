import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { Button } from "@ace/ui";
import type { RouteDecision, RoutingModel, RoutingUsage, RoutingUsageRow } from "@ace/host/protocol";

import { host } from "./host";
import {
	choices,
	costHeadline,
	costText,
	counted,
	daily,
	decisionLines,
	dollars,
	filterRows,
	ledger,
	type Ledger,
	type Measure,
	modelName,
	type Period,
	series,
	tokens,
	totalCost,
	type Totals,
	totals,
	type UsageFilter,
	WORK,
	type Work,
} from "./routing-data";
import { Problem, Segmented, Select, Status } from "./settings-layout";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const exact = new Intl.NumberFormat("en-US");
const stamp = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const short = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** Chart colours from the theme's own inks, the heaviest route first. The rest share the last. */
const COLORS = [
	"var(--nv-syn-fn)",
	"var(--nv-agt)",
	"var(--nv-accent)",
	"var(--nv-syn-kw)",
	"var(--nv-syn-nu)",
];
const REST = "var(--nv-faint)";

const PERIODS: { value: `${Period}`; label: string }[] = [
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "90", label: "Last 90 days" },
];
const MEASURES: { value: Measure; label: string }[] = [
	{ value: "tokens", label: "Tokens" },
	{ value: "cost", label: "Cost" },
];
const EMPTY: UsageFilter = { period: 7, work: "", workspace: "", model: "", account: "" };

function useUsage(active: boolean) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const [state, setState] = useState<{ usage?: RoutingUsage; error?: string; busy?: boolean }>({});
	const [again, setAgain] = useState(0);
	useEffect(() => {
		if (!active || status !== "open") return;
		let live = true;
		setState((last) => ({ ...last, busy: true }));
		host.request<RoutingUsage>({ op: "routing-usage" }).then(
			(usage) => live && setState({ usage }),
			(error: Error) => live && setState((last) => ({ usage: last.usage, error: error.message })),
		);
		return () => {
			live = false;
		};
	}, [active, status, again]);
	return { ...state, reload: () => setAgain((value) => value + 1) };
}

/** Recorded tokens and their cost, by day and route, with each call's routing decision a click away. */
export function UsageView({ active, models, onConnect }: {
	active: boolean;
	models: readonly RoutingModel[];
	/** Absent where this person cannot connect servers, such as under a managed policy. */
	onConnect?: () => void;
}) {
	const { usage, error, busy, reload } = useUsage(active);
	const [filter, setFilter] = useState<UsageFilter>(EMPTY);
	const [measure, setMeasure] = useState<Measure>("tokens");
	const rows = usage?.rows ?? [];
	const options = useMemo(() => choices(rows), [rows]);
	const shown = useMemo(() => filterRows(rows, filter), [rows, filter]);
	const sum = totals(shown);
	const lines = series(shown, measure);
	const bars = daily(shown, lines, measure, filter.period);
	const set = <K extends keyof UsageFilter>(key: K, value: UsageFilter[K]) =>
		setFilter((last) => ({ ...last, [key]: value }));
	const names = useMemo(() => {
		const base = options.models.map(([key, model]) => [key, modelName(model, models), model.provider] as const);
		// Two routes that read alike, such as one model through two runtimes, add their provider.
		return new Map(base.map(([key, label, provider]) => [
			key,
			base.filter((other) => other[1] === label).length > 1 ? `${label} · ${provider}` : label,
		]));
	}, [options, models]);
	const name = (key: string) => names.get(key) ?? "Other models";
	const filtered = filter.work || filter.workspace || filter.model || filter.account;
	const priced = sum.reportedRecords + sum.estimatedRecords > 0;
	const headline = costHeadline(sum);

	if (!usage) {
		return (
			<div className="flex flex-col gap-2">
				{busy && <Status>Loading…</Status>}
				{error && <Problem>{error}</Problem>}
				{error && <div><Button variant="outline" onClick={reload}>Try again</Button></div>}
			</div>
		);
	}

	if (!rows.length) {
		return (
			<div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border p-5">
				<h3 className="text-sm font-medium">No usage recorded yet</h3>
				<div className="flex gap-2">
					{onConnect && <Button onClick={onConnect}>Connect a server</Button>}
					<Button variant="ghost" disabled={busy} onClick={reload}>{busy ? "Refreshing…" : "Refresh"}</Button>
				</div>
				{error && <Problem>{error}</Problem>}
				<Gaps gaps={usage.gaps} />
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-5">
			<div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter usage">
				<Select
					aria-label="Period"
					value={String(filter.period)}
					onChange={(event) => set("period", Number(event.target.value) as Period)}
				>
					{PERIODS.map((period) => <option key={period.value} value={period.value}>{period.label}</option>)}
				</Select>
				<Select aria-label="Work" value={filter.work} onChange={(event) => set("work", event.target.value as Work | "")}>
					<option value="">All work</option>
					{options.work.map((work) => <option key={work} value={work}>{WORK[work]}</option>)}
				</Select>
				{options.workspaces.length > 1 && (
					<Select aria-label="Workspace" value={filter.workspace} onChange={(event) => set("workspace", event.target.value)}>
						<option value="">All workspaces</option>
						{options.workspaces.map((value) => <option key={value} value={value}>{value}</option>)}
					</Select>
				)}
				<Select aria-label="Model" className="max-w-48" value={filter.model} onChange={(event) => set("model", event.target.value)}>
					<option value="">All models</option>
					{options.models.map(([key]) => <option key={key} value={key}>{name(key)}</option>)}
				</Select>
				{options.accounts.length > 0 && (
					<Select aria-label="Account" value={filter.account} onChange={(event) => set("account", event.target.value)}>
						<option value="">All accounts</option>
						{options.accounts.map((value) => <option key={value} value={value}>{value}</option>)}
					</Select>
				)}
				{filtered && (
					<Button variant="ghost" size="sm" onClick={() => setFilter({ ...EMPTY, period: filter.period })}>
						Clear
					</Button>
				)}
				<div className="ml-auto flex items-center gap-1">
					<Button variant="ghost" size="sm" disabled={busy} onClick={reload}>
						{busy ? "Refreshing…" : "Refresh"}
					</Button>
					<Segmented aria-labelledby="usage-measure" value={measure} options={MEASURES} onChange={setMeasure} />
					<span id="usage-measure" hidden>Measure</span>
				</div>
			</div>

			<div className="grid gap-4 @xl:grid-cols-[minmax(0,1fr)_auto] @xl:items-end" aria-live="polite">
				<div className="flex min-w-0 flex-col gap-0.5">
					<p className="text-xs text-muted-foreground">{measure === "tokens" ? "Tokens" : headline.label}</p>
					<p className="text-2xl font-semibold tracking-tight tabular-nums">
						{measure === "tokens" ? exact.format(sum.tokens) : headline.value}
					</p>
					<Coverage sum={sum} measure={measure} />
				</div>
				<dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs @md:grid-cols-4">
					{([
						["Input", sum.input],
						["Cache read", sum.cacheRead],
						["Cache write", sum.cacheWrite],
						["Output", sum.output],
					] as const).map(([label, value]) => (
						<div key={label} className="flex flex-col">
							<dt className="text-muted-foreground">{label}</dt>
							<dd className="tabular-nums" title={exact.format(value)}>{compact.format(value)}</dd>
						</div>
					))}
				</dl>
			</div>

			{shown.length
				? (
					<>
						{measure === "cost" && !priced
							? <Status>No call in this selection has a price.</Status>
							: <Chart bars={bars} lines={lines} measure={measure} name={name} />}
						<Ledgers lines={ledger(shown, measure)} name={name} />
					</>
				)
				: (
					<div className="flex items-center gap-3">
						<Status>
							{filtered ? "Nothing matches these filters." : `Nothing ran in the last ${filter.period} days.`}
						</Status>
						{filtered
							? <Button variant="ghost" size="sm" onClick={() => setFilter({ ...EMPTY, period: filter.period })}>Clear filters</Button>
							: filter.period < 90 && <Button variant="ghost" size="sm" onClick={() => set("period", 90)}>Show 90 days</Button>}
					</div>
				)}
			{error && <Problem>{error}</Problem>}
			<Gaps gaps={usage.gaps} />
		</div>
	);
}

/**
 * What the total covers and leaves out: records without a call count, charges, estimates, usage on
 * plans and unpriced usage with their tokens when any were recorded, and incomplete records.
 */
function Coverage({ sum, measure }: { sum: Totals; measure: Measure }) {
	// In cost, a single priced kind is already the headline's amount, so only mixed kinds repeat amounts.
	const amounts = measure === "tokens" || (sum.reportedRecords > 0 && sum.estimatedRecords > 0);
	const mixed = sum.unpricedRecords > 0 || sum.subscriptionRecords > 0 || sum.partial > 0;
	const withTokens = (text: string, value: number) => value ? `${text} (${compact.format(value)} tokens)` : text;
	const all = counted(sum);
	const plan = counted(sum, "subscription");
	const free = counted(sum, "unpriced");
	// A kind that covers every record is named without counting again.
	const plans = sum.subscriptionRecords === sum.records
		? all.count === 1 ? "on a plan" : "on plans"
		: `${plan.text} on ${plan.count === 1 ? "a plan" : "plans"}`;
	const unpriced = sum.unpricedRecords === sum.records ? "unpriced" : `${free.count} unpriced ${free.noun}`;
	const parts = [
		sum.uncounted > 0 && (sum.uncounted === sum.records ? "without call counts" : `${sum.uncounted} without a call count`),
		sum.reportedRecords > 0 && (amounts ? `${dollars(sum.reported)} reported` : mixed && "Reported by providers"),
		sum.estimatedRecords > 0 && (amounts ? `${dollars(sum.estimated)} estimated from your rates` : mixed && "Estimated from your rates"),
		sum.subscriptionRecords > 0 && withTokens(plans, sum.subscription),
		sum.unpricedRecords > 0 && withTokens(unpriced, sum.unpriced),
		sum.partial > 0 && `${sum.partial} incomplete ${sum.partial === 1 ? "record" : "records"}`,
	].filter(Boolean);
	return (
		<p className="text-xs/relaxed text-muted-foreground">
			{all.text}
			{parts.length > 0 && ` · ${parts.join(" · ")}`}
		</p>
	);
}

function Chart({ bars, lines, measure, name }: {
	bars: ReturnType<typeof daily>;
	lines: ReturnType<typeof series>;
	measure: Measure;
	name: (key: string) => string;
}) {
	const max = Math.max(...bars.map((bar) => bar.total), 0);
	const format = (value: number) => measure === "tokens" ? compact.format(value) : dollars(value);
	const color = (key: string) => key ? COLORS[lines.findIndex((line) => line.key === key)] ?? REST : REST;
	const step = bars.length > 7 ? Math.ceil(bars.length / 6) : 1;
	// Ninety bars need narrower gaps to keep a visible bar on a phone.
	const gap = bars.length > 30 ? "gap-px" : "gap-[3px]";
	if (!max) {
		return (
			<Status>
				{measure === "tokens" ? "No call in this selection recorded tokens." : `Every priced call in this selection cost ${dollars(0)}.`}
			</Status>
		);
	}
	return (
		<figure className="flex flex-col gap-2">
			<div
				role="img"
				aria-label={`${measure === "tokens" ? "Tokens" : "Cost"} per day, highest ${format(max)}`}
				className={`flex h-32 items-end ${gap} border-b border-border/60`}
			>
				{bars.map((bar) => {
					const date = new Date(`${bar.date}T00:00`);
					const detail = lines
						.filter((line) => bar.values.get(line.key))
						.map((line) => `${name(line.key)} ${format(bar.values.get(line.key)!)}`)
						.join("\n");
					return (
						<div
							key={bar.date}
							title={`${short.format(date)}: ${format(bar.total)}${detail ? `\n${detail}` : ""}`}
							className="flex h-full min-w-0 flex-1 flex-col justify-end"
						>
							<div
								className="flex w-full flex-col-reverse overflow-hidden rounded-t-[3px] transition-[height] duration-300 ease-out motion-reduce:transition-none"
								style={{ height: `${(bar.total / max) * 100}%` }}
							>
								{lines.map((line) => {
									const value = bar.values.get(line.key);
									if (!value) return null;
									return (
										<span
											key={line.key || "rest"}
											className="block w-full"
											style={{ height: `${(value / bar.total) * 100}%`, background: color(line.key) }}
										/>
									);
								})}
							</div>
						</div>
					);
				})}
			</div>
			<div className={`flex ${gap} text-[11px] text-muted-foreground tabular-nums`} aria-hidden>
				{bars.map((bar, index) => (
					<span key={bar.date} className="min-w-0 flex-1 overflow-visible whitespace-nowrap">
						{index % step === 0 ? short.format(new Date(`${bar.date}T00:00`)) : ""}
					</span>
				))}
			</div>
			<figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
				{lines.map((line) => (
					<span key={line.key || "rest"} className="flex min-w-0 items-center gap-1.5">
						<span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: color(line.key) }} />
						<span className="truncate">{name(line.key)}</span>
					</span>
				))}
			</figcaption>
		</figure>
	);
}

function Ledgers({ lines, name }: { lines: Ledger[]; name: (key: string) => string }) {
	const [open, setOpen] = useState<string>();
	return (
		<section aria-label="Usage by model" className="flex flex-col">
			<div className="grid grid-cols-[minmax(0,1fr)_5rem_5rem] gap-3 border-b border-border/60 pb-1.5 text-xs text-muted-foreground @md:grid-cols-[minmax(0,1fr)_5rem_5rem_6rem]">
				<span>Model</span>
				<span className="text-right">Tokens</span>
				<span className="hidden text-right @md:block">Output</span>
				<span className="text-right">Cost</span>
			</div>
			{lines.map((line) => {
				const expanded = open === line.key;
				return (
					<div key={line.key} className="border-b border-border/60 last:border-b-0">
						<button
							type="button"
							aria-expanded={expanded}
							onClick={() => setOpen(expanded ? undefined : line.key)}
							className="grid w-full grid-cols-[minmax(0,1fr)_5rem_5rem] items-center gap-3 py-2 text-left text-xs outline-none hover:bg-foreground/[0.03] focus-visible:ring-2 focus-visible:ring-ring/50 @md:grid-cols-[minmax(0,1fr)_5rem_5rem_6rem]"
						>
							<span className="flex min-w-0 flex-col">
								<span className="truncate text-sm text-foreground">{name(line.key)}</span>
								<span className="truncate text-muted-foreground">
									{[
										...line.accounts,
										counted(line.totals).text,
										...line.totals.partial ? [`${line.totals.partial} incomplete`] : [],
									].join(" · ")}
								</span>
							</span>
							<span className="text-right tabular-nums">{compact.format(line.totals.tokens)}</span>
							<span className="hidden text-right tabular-nums @md:block">{compact.format(line.totals.output)}</span>
							<span className="text-right tabular-nums">
								{totalCost(line.totals, dollars)}
							</span>
						</button>
						{expanded && <Calls rows={line.rows} />}
					</div>
				);
			})}
		</section>
	);
}

const PAGE = 12;

/** A route's records, newest first, each with its call count when not one and why it ran there when the host recorded a decision. */
function Calls({ rows }: { rows: RoutingUsageRow[] }) {
	const [count, setCount] = useState(PAGE);
	return (
		<ul className="mb-2 flex flex-col gap-1 rounded-md bg-muted/40 p-2 text-xs">
			{rows.slice(0, count).map((row, index) => (
				<li key={`${row.at}-${index}`} className="flex flex-col gap-0.5 rounded px-1.5 py-1">
					<div className="flex flex-wrap items-baseline gap-x-2">
						<time dateTime={row.at} className="tabular-nums text-muted-foreground">{stamp.format(new Date(row.at))}</time>
						<span className="min-w-0 truncate text-foreground">{row.label}</span>
						<span className="text-muted-foreground">{WORK[row.work]} · {row.workspace}</span>
						<span className="ml-auto tabular-nums">
							{exact.format(tokens(row))} · {costText(row, dollars)}
						</span>
					</div>
					{(row.partial || row.actualModel || (row.calls !== null && row.calls !== 1)) && (
						<p className="text-muted-foreground">
							{[
								row.calls !== null && row.calls !== 1 && `${row.calls} calls`,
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
						Show more ({rows.length - count})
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

function Gaps({ gaps }: { gaps: readonly string[] }) {
	if (!gaps.length) return null;
	return (
		<section aria-label="Coverage gaps" className="flex flex-col gap-1">
			<h4 className="text-xs font-medium">Not counted</h4>
			<ul className="flex flex-col gap-0.5 text-xs/relaxed text-muted-foreground">
				{gaps.map((gap) => <li key={gap}>{gap}</li>)}
			</ul>
		</section>
	);
}

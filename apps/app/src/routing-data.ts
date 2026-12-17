import type { RouteDecision, RouteRef, RoutingModel, RoutingUsageRow } from "@ace/host/protocol";

import { decisionSource, routeLabel, serverName } from "./route-label";

export type Work = RoutingUsageRow["work"];
export type Measure = "tokens" | "cost";
export type Period = 7 | 30 | 90;

/** The usage view's filters. An empty string keeps every value of that field. */
export type UsageFilter = {
	period: Period;
	work: Work | "";
	workspace: string;
	model: string;
	account: string;
};

export const WORK: Record<Work, string> = {
	chat: "Chats and agents",
	review: "Final reviews",
	caption: "Tool captions",
	recap: "Recaps",
};

const usd = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 2,
});
const fine = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	minimumFractionDigits: 2,
	maximumFractionDigits: 4,
});

/**
 * A decision's cause and reason with nothing said twice. A hold names only the rule it came
 * through, and a rule match drops the host's "Matched <rule>." opening while keeping any facts after it.
 */
export function decisionLines(decision: Pick<RouteDecision, "source" | "rule" | "reason">) {
	const source = decision.source === "hold"
		? decision.rule && `From ${decision.rule}`
		: decisionSource(decision);
	const opening = decision.rule && `Matched ${decision.rule}.`;
	const reason = decision.source === "rule" && opening && decision.reason.startsWith(opening)
		? decision.reason.slice(opening.length).trim()
		: decision.reason;
	return { source: source || undefined, reason: reason || undefined };
}

/**
 * The cost headline's label and amount. The label says whether the amount is charged, estimated
 * or both, whether some records in the selection have no price, and whether some records are incomplete.
 */
export function costHeadline(sum: Totals) {
	const priced = sum.reportedRecords + sum.estimatedRecords;
	if (!priced) return { label: "Cost, USD", value: unpricedText(sum) };
	const label = sum.unpricedRecords || sum.subscriptionRecords
		? "Cost of priced calls, USD"
		: sum.partial
		? "Known cost, USD"
		: !sum.reportedRecords
		? "Estimated cost, USD"
		: !sum.estimatedRecords
		? "Charged, USD"
		: "Charged and estimated, USD";
	return { label, value: dollars(sum.reported + sum.estimated) };
}

/** Dollars that never round a positive amount down to zero. */
export const dollars = (value: number) =>
	value > 0 && value < 0.0001 ? "<$0.0001" : value > 0 && value < 0.01 ? fine.format(value) : usd.format(value);

/** A chat's cost to four decimals, never rounding a positive amount to zero; `Unavailable` when any of its work has no price. */
export const chatCost = (value: number | undefined) =>
	value === undefined ? "Unavailable" : value > 0 && value < 0.0001 ? "<$0.0001" : fine.format(value);

export const routeKey =(model: RouteRef) => `${model.provider}/${model.modelId}`;

/** The number typed in plain decimal or exponent form, such as 0.5, .5 or 1e-3, else NaN. Signs, commas and hex never read. */
export function decimalNumber(text: string) {
	const value = text.trim();
	const number = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN;
	// A positive value too small for a double reads as 0, which it never is.
	const underflow = number === 0 && /[1-9]/.test(value.split(/e/i)[0]!);
	return Number.isFinite(number) && !underflow ? number : NaN;
}

/** The safe whole number typed in digits only, else NaN. */
export function wholeNumber(text: string) {
	const value = text.trim();
	return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
}

/** How usage groups a route. A server's model is one group across its tests and edits, and any other route is its own. */
export function usageKey(model: RouteRef) {
	const server = serverName(model.provider);
	return server ? `endpoint:${server}/${model.modelId}` : routeKey(model);
}

/** A route's name on the routing page, the host's name for a catalog model or else its model and server. */
export function modelName(model: RouteRef, models: readonly RoutingModel[] = []) {
	if (serverName(model.provider)) return routeLabel(model);
	return models.find((value) => routeKey(value) === routeKey(model))?.name ?? model.modelId;
}


/** The local calendar day of `time`, as `YYYY-MM-DD`. */
export function day(time: number | string) {
	const date = new Date(time);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The period's calendar days, oldest first, ending today, whatever clock changes fall inside it. */
export function days(period: Period, now = Date.now()) {
	const today = new Date(now);
	return Array.from({ length: period }, (_, index) =>
		day(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (period - 1 - index)).getTime()));
}

export function filterRows(rows: readonly RoutingUsageRow[], filter: UsageFilter, now = Date.now()) {
	const shown = new Set(days(filter.period, now));
	return rows.filter((row) =>
		shown.has(day(row.at))
		&& (!filter.work || row.work === filter.work)
		&& (!filter.workspace || row.workspace === filter.workspace)
		&& (!filter.model || usageKey(row.model) === filter.model)
		&& (!filter.account || row.account === filter.account)
	);
}

export const tokens = (row: Pick<RoutingUsageRow, "input" | "output" | "cacheRead" | "cacheWrite">) =>
	row.input + row.output + row.cacheRead + row.cacheWrite;

/** A row's dollars. Only a reported charge or an estimate from entered rates counts, an explicit zero included. */
export const priced = (row: RoutingUsageRow) =>
	(row.pricing === "reported" || row.pricing === "estimated") && row.costUsd !== null ? row.costUsd : undefined;

/**
 * A selection's usage. Tokens and dollars count each record once, since a record already sums its
 * calls. Call counts add only the records that report one; `uncounted` holds the records that do not.
 */
export type Totals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	tokens: number;
	records: number;
	calls: number;
	uncounted: number;
	reported: number;
	estimated: number;
	/** Records with a reported charge, and records estimated from entered rates, explicit zeros included. */
	reportedRecords: number;
	estimatedRecords: number;
	/** Tokens whose cost no price covers, apart from subscriptions. */
	unpriced: number;
	subscription: number;
	/** Records with no price and records on a plan, zero-token records included, and their counted calls. */
	unpricedRecords: number;
	subscriptionRecords: number;
	unpricedCalls: number;
	subscriptionCalls: number;
	/** Rows whose totals the source marked incomplete. */
	partial: number;
};

export function totals(rows: readonly RoutingUsageRow[]): Totals {
	const sum: Totals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		tokens: 0,
		records: 0,
		calls: 0,
		uncounted: 0,
		reported: 0,
		estimated: 0,
		reportedRecords: 0,
		estimatedRecords: 0,
		unpriced: 0,
		subscription: 0,
		unpricedRecords: 0,
		subscriptionRecords: 0,
		unpricedCalls: 0,
		subscriptionCalls: 0,
		partial: 0,
	};
	for (const row of rows) {
		sum.input += row.input;
		sum.output += row.output;
		sum.cacheRead += row.cacheRead;
		sum.cacheWrite += row.cacheWrite;
		sum.tokens += tokens(row);
		sum.records++;
		if (row.calls === null) sum.uncounted++;
		const calls = row.calls ?? 0;
		sum.calls += calls;
		if (row.partial) sum.partial++;
		const cost = priced(row);
		if (cost !== undefined && row.pricing === "reported") {
			sum.reported += cost;
			sum.reportedRecords++;
		} else if (cost !== undefined) {
			sum.estimated += cost;
			sum.estimatedRecords++;
		}
		else if (row.pricing === "subscription") {
			sum.subscription += tokens(row);
			sum.subscriptionRecords++;
			sum.subscriptionCalls += calls;
		} else {
			sum.unpriced += tokens(row);
			sum.unpricedRecords++;
			sum.unpricedCalls += calls;
		}
	}
	return sum;
}

/**
 * How many of a total's units there are and what they are called. Calls when every record reports
 * its count, records otherwise, so a missing count never reads as zero or one call.
 */
export function counted(sum: Totals, kind?: "unpriced" | "subscription") {
	const exact = !sum.uncounted;
	const count = !kind
		? exact ? sum.calls : sum.records
		: exact ? sum[`${kind}Calls`] : sum[`${kind}Records`];
	const noun = exact ? count === 1 ? "call" : "calls" : count === 1 ? "record" : "records";
	return { count, noun, text: `${count} ${noun}` };
}

export const measured = (row: RoutingUsageRow, measure: Measure) =>
	measure === "tokens" ? tokens(row) : priced(row) ?? 0;

export type Series = { key: string; model?: RouteRef };

/** The `limit` routes that weigh most, then one series for the rest. */
export function series(rows: readonly RoutingUsageRow[], measure: Measure, limit = 5): Series[] {
	const weight = new Map<string, { model: RouteRef; value: number }>();
	for (const row of rows) {
		const key = usageKey(row.model);
		const entry = weight.get(key) ?? { model: row.model, value: 0 };
		entry.value += measured(row, measure);
		weight.set(key, entry);
	}
	const ranked = [...weight.entries()]
		.filter(([, entry]) => entry.value > 0)
		.sort((a, b) => b[1].value - a[1].value);
	const top = ranked.slice(0, limit).map(([key, entry]) => ({ key, model: entry.model }));
	return ranked.length > limit ? [...top, { key: "" }] : top;
}

/** Each day's value per series. A route outside the series counts toward the last, unnamed one. */
export function daily(rows: readonly RoutingUsageRow[], shown: readonly Series[], measure: Measure, period: Period, now = Date.now()) {
	const keys = new Set(shown.map((entry) => entry.key));
	const buckets = new Map(days(period, now).map((date) => [date, new Map<string, number>()]));
	for (const row of rows) {
		const bucket = buckets.get(day(row.at));
		if (!bucket) continue;
		const key = keys.has(usageKey(row.model)) ? usageKey(row.model) : "";
		bucket.set(key, (bucket.get(key) ?? 0) + measured(row, measure));
	}
	return [...buckets.entries()].map(([date, values]) => ({
		date,
		values,
		total: [...values.values()].reduce((sum, value) => sum + value, 0),
	}));
}

export type Ledger = { key: string; model: RouteRef; accounts: string[]; rows: RoutingUsageRow[]; totals: Totals };

/** One line per route, the heaviest first, holding its records newest first. */
export function ledger(rows: readonly RoutingUsageRow[], measure: Measure): Ledger[] {
	const lines = new Map<string, RoutingUsageRow[]>();
	for (const row of rows) {
		const key = usageKey(row.model);
		const line = lines.get(key);
		if (line) line.push(row);
		else lines.set(key, [row]);
	}
	return [...lines.entries()]
		.map(([key, values]) => ({
			key,
			model: values[0]!.model,
			accounts: [...new Set(values.flatMap((value) => value.account ? [value.account] : []))],
			rows: values
				.map((row) => ({ row, time: Date.parse(row.at) }))
				.sort((a, b) => b.time - a.time)
				.map(({ row }) => row),
			totals: totals(values),
		}))
		.sort((a, b) =>
			measure === "tokens"
				? b.totals.tokens - a.totals.tokens
				: b.totals.reported + b.totals.estimated - a.totals.reported - a.totals.estimated
					|| b.totals.tokens - a.totals.tokens
		);
}

/** The distinct values a filter can take, in first-seen order. */
export function choices(rows: readonly RoutingUsageRow[]) {
	const unique = <T>(values: T[]) => [...new Set(values)];
	return {
		work: unique(rows.map((row) => row.work)),
		workspaces: unique(rows.map((row) => row.workspace)),
		accounts: unique(rows.flatMap((row) => row.account ? [row.account] : [])),
		models: [...new Map(rows.map((row) => [usageKey(row.model), row.model])).entries()],
	};
}

/**
 * A total's cost as text. Any priced record gives dollars, marked `est.` when no charge was reported
 * and `+` when some records have no price or are incomplete. Without one it says whether
 * the work ran on a plan.
 */
export function totalCost(sum: Totals, format: (value: number) => string) {
	if (sum.reportedRecords + sum.estimatedRecords) {
		const more = sum.unpricedRecords || sum.subscriptionRecords || sum.partial ? "+" : "";
		return `${format(sum.reported + sum.estimated)}${sum.reportedRecords ? "" : " est."}${more}`;
	}
	return unpricedText(sum);
}

const unpricedText = (sum: Totals) => sum.subscriptionRecords && !sum.unpricedRecords ? "Plan" : "Unpriced";

/** What one record cost, as a charge, an estimate with zero included, a plan or no price. */
export function costText(row: Pick<RoutingUsageRow, "pricing" | "costUsd">, format: (value: number) => string) {
	if (row.pricing === "subscription") return "Plan";
	if ((row.pricing === "reported" || row.pricing === "estimated") && row.costUsd !== null) {
		return row.pricing === "estimated" ? `${format(row.costUsd)} est.` : format(row.costUsd);
	}
	return "Unpriced";
}

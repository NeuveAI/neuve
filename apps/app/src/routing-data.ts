import type { Usage } from "@ace/channel/protocol";
import type { RouteDecision, RouteRef, RoutingModel, RoutingUsageRow } from "@ace/host/protocol";
import { sumUsd } from "@neuve/runtime/routing";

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

export const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const exact = new Intl.NumberFormat("en-US");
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
 * The cost headline's label and amount. The label says whether providers reported the amount, it was
 * estimated from rates or both, whether some records in the selection have no price, and whether some records are incomplete.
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
		? "Reported cost, USD"
		: "Reported and estimated, USD";
	return { label, value: dollars(sum.cost) };
}

/** Dollars that never round a positive amount down to zero. */
export const dollars = (value: number) =>
	value > 0 && value < 0.0001 ? "<$0.0001" : value > 0 && value < 0.01 ? fine.format(value) : usd.format(value);

/**
 * The chart's vertical scale: its top and the labels of its baseline, midpoint and top. The midpoint
 * is 1, 2, 2.5 or 5 times a power of ten, a whole number of tokens, and the top is twice it and at
 * least the peak; a peak that is not positive scales as 1. Each label states its gridline's value
 * exactly, in exponent form once a midpoint needs more than six decimals or a top reaches 10^15.
 * Above 10^308, where no such top is finite, the top is the peak itself.
 */
export function scale(peak: number, measure: Measure) {
	const cost = measure === "cost";
	const sign = cost ? "$" : "";
	const fit = peak > 0 ? Math.min(peak, Number.MAX_VALUE) : 1;
	// n × 10^p read from its decimal text: the double nearest the label, with no power to overflow.
	const value = (n: number, p: number) => Number(`${n}e${p}`);
	const label = (n: number, p: number, exponent: boolean) => {
		while (n && n % 10 === 0) [n, p] = [n / 10, p + 1];
		const amount = value(n, p);
		if (!amount) return `${sign}0`;
		if (exponent) return n < 10 ? `${sign}${n}e${p}` : `${sign}${n / 10}e${p + 1}`;
		if (!cost || amount >= 1) return `${sign}${compact.format(amount)}`;
		const digits = Math.max(2, -p);
		return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
	};
	for (let p = Math.floor(Math.log10(fit)) - 3; p <= 308; p++) {
		for (const n of [10, 20, 25, 50]) {
			if (!cost && (p < -1 || (p === -1 && n % 10))) continue;
			const [middle, top] = [value(n, p), value(2 * n, p)];
			if (!(top >= fit && top <= Number.MAX_VALUE && middle * 2 === top)) continue;
			const exponent = top >= 1e15 || (n === 25 ? -p : -p - 1) > 6;
			return { max: top, labels: [label(0, 0, exponent), label(n, p, exponent), label(2 * n, p, exponent)] as const };
		}
	}
	const written = (amount: number) => `${sign}${amount.toExponential().replace("+", "")}`;
	return { max: fit, labels: [`${sign}0`, written(fit / 2), written(fit)] as const };
}

/** A chat's cost to four decimals, never rounding a positive amount to zero; `Unavailable` when any of its work has no price. */
export const chatCost = (value: number | undefined) =>
	value === undefined ? "Unavailable" : value > 0 && value < 0.0001 ? "<$0.0001" : fine.format(value);

/** A chat's usage as the channel reports it. `partial` means some token counts may be missing. */
type ChatUsage = Pick<Usage, "totalTokens" | "cost" | "partial">;

/** Whether a chat recorded usage: tokens, a price or a flag that counts are missing. An untouched chat has none. */
export const recordedUsage = (usage: ChatUsage | undefined): usage is ChatUsage =>
	!!usage && (usage.totalTokens > 0 || usage.cost !== undefined || !!usage.partial);

/**
 * A channel's usage across its chats, or nothing when none recorded any. The cost adds each chat's
 * amount exactly, and is undefined when any chat with usage has no price, so it never reads as complete.
 */
export function channelUsage(usages: readonly (ChatUsage | undefined)[]) {
	const chats = usages.filter(recordedUsage);
	if (!chats.length) return undefined;
	const costs = chats.map((usage) => usage.cost);
	return {
		tokens: chats.reduce((sum, usage) => sum + usage.totalTokens, 0),
		cost: costs.every((cost) => cost !== undefined) ? sumUsd(costs) : undefined,
		partial: chats.some((usage) => usage.partial),
	};
}

export const routeKey = (model: RouteRef) => `${model.provider}/${model.modelId}`;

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

/** An incomplete record with no token counter reported, unlike a complete record of zero tokens. */
export const unmeasured = (row: RoutingUsageRow) => !!row.partial && !tokens(row);

export const NO_COUNT = "No token count";

/** Whether every one of some records reported no token count, so their total is unknown rather than zero. */
export const noCount = (records: number, missing: number) => records > 0 && missing === records;

/** A row's dollars. Only a reported cost or an estimate from rates counts, an explicit zero included. */
export const priced = (row: RoutingUsageRow) =>
	(row.pricing === "reported" || row.pricing === "estimated") && row.costUsd !== null ? row.costUsd : undefined;

/**
 * A selection's usage. Tokens and dollars count each record once, since a record already sums its
 * calls. Dollars add the records' stored amounts exactly and stay unrounded until displayed.
 * Call counts add only the records that report one; `uncounted` holds the records that do not.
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
	/** Reported and estimated dollars together. */
	cost: number;
	/** Records with a reported cost, and records estimated from rates, explicit zeros included. */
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
	/** Incomplete records with no token count, in all and among the unpriced and plan records. */
	unmeasured: number;
	unpricedUnmeasured: number;
	subscriptionUnmeasured: number;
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
		cost: 0,
		reportedRecords: 0,
		estimatedRecords: 0,
		unpriced: 0,
		subscription: 0,
		unpricedRecords: 0,
		subscriptionRecords: 0,
		unpricedCalls: 0,
		subscriptionCalls: 0,
		partial: 0,
		unmeasured: 0,
		unpricedUnmeasured: 0,
		subscriptionUnmeasured: 0,
	};
	const reported: number[] = [];
	const estimated: number[] = [];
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
		const missing = unmeasured(row) ? 1 : 0;
		sum.unmeasured += missing;
		const cost = priced(row);
		if (cost !== undefined && row.pricing === "reported") {
			reported.push(cost);
			sum.reportedRecords++;
		} else if (cost !== undefined) {
			estimated.push(cost);
			sum.estimatedRecords++;
		}
		else if (row.pricing === "subscription") {
			sum.subscription += tokens(row);
			sum.subscriptionRecords++;
			sum.subscriptionCalls += calls;
			sum.subscriptionUnmeasured += missing;
		} else {
			sum.unpriced += tokens(row);
			sum.unpricedRecords++;
			sum.unpricedCalls += calls;
			sum.unpricedUnmeasured += missing;
		}
	}
	sum.reported = sumUsd(reported);
	sum.estimated = sumUsd(estimated);
	sum.cost = reported.length && estimated.length ? sumUsd([...reported, ...estimated]) : sum.reported || sum.estimated;
	return sum;
}

/**
 * How many of a total's units there are and what they are called. Calls when every record reports
 * its count, records otherwise, so a missing count never reads as zero or one call.
 */
export function counted(sum: Totals, kind?: "unpriced" | "subscription") {
	const hasCounts = !sum.uncounted;
	const count = !kind
		? hasCounts ? sum.calls : sum.records
		: hasCounts ? sum[`${kind}Calls`] : sum[`${kind}Records`];
	const noun = hasCounts ? count === 1 ? "call" : "calls" : count === 1 ? "record" : "records";
	return { count, noun, text: `${exact.format(count)} ${noun}` };
}

/** A zero-token failure still needs a count when explaining what the price leaves out. */
export function priceExclusions(sum: Totals) {
	const plans = counted(sum, "subscription");
	const unknown = counted(sum, "unpriced");
	const planLabel = `${plans.text} on ${plans.count === 1 ? "a plan" : "plans"}`;
	const unknownLabel = `${exact.format(unknown.count)} unpriced ${unknown.noun}`;
	const text = [
		sum.subscriptionRecords && (sum.subscription ? `${compact.format(sum.subscription)} on plans` : planLabel),
		sum.unpricedRecords && (sum.unpriced ? `${compact.format(sum.unpriced)} unpriced` : unknownLabel),
	].filter(Boolean).join(" · ");
	return { planLabel, unknownLabel, text };
}

const measured = (row: RoutingUsageRow, measure: Measure) =>
	measure === "tokens" ? tokens(row) : priced(row) ?? 0;

/** Amounts of one measure added together, dollars exactly and unrounded. */
export const added = (values: readonly number[], measure: Measure) =>
	measure === "cost" ? sumUsd(values) : values.reduce((sum, value) => sum + value, 0);

/** Keep the same model keys as the filters and ledger, even for the smallest slice of a day. */
export function daily(rows: readonly RoutingUsageRow[], measure: Measure, period: Period, now = Date.now()) {
	const buckets = new Map(days(period, now).map((date) => [date, [] as RoutingUsageRow[]]));
	for (const row of rows) buckets.get(day(row.at))?.push(row);
	return [...buckets].map(([date, entries]) => {
		const amounts = new Map<string, number[]>();
		for (const row of entries) {
			const key = usageKey(row.model);
			const value = measured(row, measure);
			if (!value) continue;
			const list = amounts.get(key);
			if (list) list.push(value);
			else amounts.set(key, [value]);
		}
		const values = new Map([...amounts].map(([key, list]) => [key, added(list, measure)]));
		const sum = totals(entries);
		return { date, values, sum, total: measure === "tokens" ? sum.tokens : sum.cost };
	});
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
				: b.totals.cost - a.totals.cost || b.totals.tokens - a.totals.tokens
		);
}

/**
 * The distinct values a filter can take, in first-seen order. Models come by first use, the
 * earliest record first and the key breaking ties, so a route keeps its place in any report order
 * and when another starts reporting.
 */
export function choices(rows: readonly RoutingUsageRow[]) {
	const unique = <T>(values: T[]) => [...new Set(values)];
	const first = new Map<string, { model: RouteRef; time: number }>();
	for (const row of rows) {
		const key = usageKey(row.model);
		const time = Date.parse(row.at);
		const seen = first.get(key);
		if (!seen || time < seen.time) first.set(key, { model: row.model, time });
	}
	return {
		work: unique(rows.map((row) => row.work)),
		workspaces: unique(rows.map((row) => row.workspace)),
		accounts: unique(rows.flatMap((row) => row.account ? [row.account] : [])),
		models: [...first]
			.sort(([a, x], [b, y]) => x.time - y.time || (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, { model }]) => [key, model] as const),
	};
}

/**
 * A total's cost as text. Any priced record gives dollars, marked `est.` when any of them is an
 * estimate and `+` when some records have no price or are incomplete. Without one it says whether
 * the work ran on a plan.
 */
export function totalCost(sum: Totals, format: (value: number) => string) {
	if (sum.reportedRecords + sum.estimatedRecords) {
		const more = sum.unpricedRecords || sum.subscriptionRecords || sum.partial ? "+" : "";
		return `${format(sum.cost)}${sum.estimatedRecords ? " est." : ""}${more}`;
	}
	return unpricedText(sum);
}

const unpricedText = (sum: Totals) => sum.subscriptionRecords && !sum.unpricedRecords ? "Plan" : "Unpriced";

/** What one record cost, as a reported cost, an estimate with zero included, a plan or no price. */
export function costText(row: Pick<RoutingUsageRow, "pricing" | "costUsd">, format: (value: number) => string) {
	if (row.pricing === "subscription") return "Plan";
	if ((row.pricing === "reported" || row.pricing === "estimated") && row.costUsd !== null) {
		return row.pricing === "estimated" ? `${format(row.costUsd)} est.` : format(row.costUsd);
	}
	return "Unpriced";
}

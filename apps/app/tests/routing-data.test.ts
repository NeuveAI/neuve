// Why: the usage view must not blur what a total stands for. A reported cost, an estimate from
// rates (an explicit zero included), plan usage and unpriced work stay apart, incomplete
// records are counted, and filters and days select exactly the calls they name. Many sub-cent
// amounts add exactly and round once when shown, so a total never loses a cent. Typed numbers are
// read exactly as written or not at all, since a reread price or token count changes billing.
import { expect, test } from "bun:test";

import type { RoutingUsageRow } from "@ace/host/protocol";

import { channelUsage, chatCost, costHeadline, daily, day, decimalNumber, decisionLines, dollars, filterRows, ledger, scale, totalCost, totals, type UsageFilter, wholeNumber } from "../src/routing-data";

const NOW = Date.parse("2026-12-16T12:00:00");
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
const local = { provider: "endpoint:studio:0a1b2c3d4e5f60718293", modelId: "llama" };
const api = { provider: "anthropic", modelId: "claude-x" };
const plan = { provider: "claude-code", modelId: "opus" };

function row(fields: Partial<RoutingUsageRow>): RoutingUsageRow {
	return {
		at: at(0),
		calls: 1,
		workspace: "neuve",
		work: "chat",
		label: "Chat",
		model: api,
		input: 100,
		output: 50,
		cacheRead: 30,
		cacheWrite: 20,
		costUsd: null,
		pricing: "unknown",
		...fields,
	};
}

const rows = [
	row({ model: api, pricing: "reported", costUsd: 0.5 }),
	row({ model: local, pricing: "estimated", costUsd: 0, work: "recap" }),
	row({ model: plan, pricing: "subscription", account: "work", work: "review", at: at(2) }),
	row({ model: local, pricing: "unknown", partial: true, workspace: "ace", at: at(10) }),
];
const all: UsageFilter = { period: 30, work: "", workspace: "", model: "", account: "" };

test("charges, estimates, plans and unpriced tokens are summed apart", () => {
	const sum = totals(rows);
	expect(sum).toMatchObject({
		records: 4,
		calls: 4,
		tokens: 800,
		input: 400,
		output: 200,
		cacheRead: 120,
		cacheWrite: 80,
		reported: 0.5,
		reportedRecords: 1,
		estimated: 0,
		estimatedRecords: 1,
		subscription: 200,
		unpriced: 200,
		partial: 1,
	});
});

test("an explicit zero estimate reads as an estimate, and no price never reads as free", () => {
	const dollars = (value: number) => `$${value.toFixed(2)}`;
	expect(totalCost(totals([rows[1]!]), dollars)).toBe("$0.00 est.");
	expect(totalCost(totals([rows[3]!]), dollars)).toBe("Unpriced");
	expect(totalCost(totals([rows[2]!]), dollars)).toBe("Plan");
	expect(totalCost(totals(rows), dollars)).toBe("$0.50 est.+");
});

test("filters select by period, work, workspace, model and account", () => {
	expect(filterRows(rows, { ...all, period: 7 }, NOW)).toHaveLength(3);
	expect(filterRows(rows, { ...all, work: "review" }, NOW)).toEqual([rows[2]!]);
	expect(filterRows(rows, { ...all, workspace: "ace" }, NOW)).toEqual([rows[3]!]);
	expect(filterRows(rows, { ...all, model: "endpoint:studio/llama" }, NOW)).toEqual([rows[1]!, rows[3]!]);
	expect(filterRows(rows, { ...all, account: "work" }, NOW)).toEqual([rows[2]!]);
});

test("daily stacks keep each model and provider separate, including the smallest segment", () => {
	const bars = daily([...rows, row({ model: { ...api, provider: "gateway" }, input: 1 })], "tokens", 7, NOW);
	expect(bars).toHaveLength(7);
	expect(bars.at(-1)).toMatchObject({ date: day(NOW), total: 501 });
	expect([...bars.at(-1)!.values]).toEqual([
		["anthropic/claude-x", 200],
		["endpoint:studio/llama", 200],
		["gateway/claude-x", 101],
	]);
	expect(bars.at(-3)!.total).toBe(200);
});

test("cost stacks omit unpriced work while distinguishing zero estimates, plans and empty days", () => {
	const bars = daily(rows, "cost", 7, NOW);
	expect([...bars.at(-1)!.values]).toEqual([["anthropic/claude-x", 0.5]]);
	expect(bars.at(-1)!.sum.estimatedRecords).toBe(1);
	expect(bars.at(-2)!.sum.records).toBe(0);
	expect(bars.at(-3)!.sum.subscription).toBe(200);
	expect(bars.at(-3)!.total).toBe(0);
});

test("a decision says each fact once", () => {
	expect(decisionLines({ source: "rule", rule: "Local recaps", reason: "Matched Local recaps." }))
		.toEqual({ source: "Matched a rule · Local recaps", reason: undefined });
	expect(decisionLines({ source: "rule", rule: "Low", reason: "Matched Low. 12% remains, below 20%." }).reason)
		.toBe("12% remains, below 20%.");
	expect(decisionLines({ source: "hold", rule: "Low", reason: "No eligible route for Low." }))
		.toEqual({ source: "From Low", reason: "No eligible route for Low." });
	expect(decisionLines({ source: "hold", reason: "Choose a default." })).toEqual({ source: undefined, reason: "Choose a default." });
});

test("the cost headline says what its amount covers", () => {
	expect(costHeadline(totals([row({ pricing: "estimated", costUsd: 0.004 })]))).toEqual({
		label: "Estimated cost, USD",
		value: "$0.004",
	});
	expect(costHeadline(totals([row({ pricing: "estimated", costUsd: 4.54 }), row({})])).label).toBe("Cost of priced calls, USD");
	expect(costHeadline(totals([row({ pricing: "reported", costUsd: 1 })])).label).toBe("Reported cost, USD");
	expect(costHeadline(totals([row({})]))).toEqual({ label: "Cost, USD", value: "Unpriced" });
});

test("calls with no recorded tokens still count toward what a total leaves out", () => {
	const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const dollars = (value: number) => `$${value.toFixed(2)}`;
	const mixed = totals([row({ pricing: "reported", costUsd: 0.5 }), row({ ...none })]);
	expect(mixed).toMatchObject({ unpriced: 0, unpricedCalls: 1, tokens: 200 });
	expect(costHeadline(mixed).label).toBe("Cost of priced calls, USD");
	expect(totalCost(mixed, dollars)).toBe("$0.50+");
	const plan = totals([row({ ...none, pricing: "subscription" })]);
	expect(plan).toMatchObject({ subscription: 0, subscriptionCalls: 1 });
	expect(totalCost(plan, dollars)).toBe("Plan");
	expect(costHeadline(plan).value).toBe("Plan");
	expect(totalCost(totals([row({ ...none, pricing: "estimated", costUsd: 0 })]), dollars)).toBe("$0.00 est.");
});

test("a priced total with incomplete records never reads as complete billing", () => {
	const dollars = (value: number) => `$${value.toFixed(2)}`;
	const partial = totals([row({ pricing: "reported", costUsd: 0.5, partial: true })]);
	expect(costHeadline(partial).label).not.toBe("Reported cost, USD");
	expect(totalCost(partial, dollars)).toBe("$0.50+");
	const unknown = totals([row({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, partial: true })]);
	expect(totalCost(unknown, dollars)).toBe("Unpriced");
	expect(costHeadline(unknown).value).toBe("Unpriced");
});

test("a small positive cost never reads as zero", () => {
	expect(dollars(0.004)).toBe("$0.004");
	expect(dollars(0.00001)).toBe("<$0.0001");
	expect(dollars(0)).toBe("$0.00");
	expect(totalCost(totals([row({ pricing: "reported", costUsd: 0.003 })]), dollars)).toBe("$0.003");
});

/** A chart label read back as the number it names. */
const read = (label: string) => {
	const [, digits, suffix] = /^\$?([\d.]+(?:e-?\d+)?)([KMBT]?)$/.exec(label)!;
	return Number(digits) * 10 ** (3 * " KMBT".indexOf(suffix || " "));
};

// The chart's gridlines are read as amounts, so each label must name its line's exact value.
test("each chart gridline is labelled with its exact value", () => {
	expect(scale(0.024, "cost")).toEqual({ max: 0.04, labels: ["$0", "$0.02", "$0.04"] });
	expect(scale(0.00003, "cost")).toEqual({ max: 0.00004, labels: ["$0", "$0.00002", "$0.00004"] });
	expect(scale(0.0045, "cost").labels).toEqual(["$0", "$0.0025", "$0.005"]);
	expect(scale(1, "cost").labels).toEqual(["$0", "$0.50", "$1"]);
	expect(scale(2_300_000, "tokens")).toEqual({ max: 4_000_000, labels: ["0", "2M", "4M"] });
	expect(scale(23, "tokens")).toEqual({ max: 40, labels: ["0", "20", "40"] });
	expect(scale(1, "tokens")).toEqual({ max: 2, labels: ["0", "1", "2"] });
	expect(scale(5, "tokens")).toEqual({ max: 10, labels: ["0", "5", "10"] });

	expect(scale(4.5e-7, "cost").labels).toEqual(["$0", "$2.5e-7", "$5e-7"]);
	expect(scale(2e15, "tokens").labels).toEqual(["0", "1e15", "2e15"]);

	for (const measure of ["cost", "tokens"] as const) {
		for (let p = -9; p <= 16; p++) {
			for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 7.5, 9.9, 10]) {
				const peak = m * 10 ** p;
				if (measure === "tokens" && peak < 1) continue;
				const { max, labels } = scale(peak, measure);
				expect(max).toBeGreaterThanOrEqual(peak);
				expect(max).toBeLessThanOrEqual(2.5 * peak);
				expect(labels.map(read)).toEqual([0, max / 2, max]);
				expect(Math.max(...labels.map((label) => label.length))).toBeLessThanOrEqual(9);
				if (measure === "tokens") expect(Number.isInteger(max / 2)).toBe(true);
			}
		}
	}
});

// A gateway or rate can report any finite amount, and no amount may stop the chart from drawing.
test("the chart's scale stays finite and exact for any amount", () => {
	expect(scale(1e-105, "cost").labels).toEqual(["$0", "$5e-106", "$1e-105"]);
	expect(scale(1e-210, "cost").labels).toEqual(["$0", "$5e-211", "$1e-210"]);
	expect(scale(Number.MIN_VALUE, "cost").labels).toEqual(["$0", "$5e-324", "$1e-323"]);
	expect(scale(1e308, "tokens").labels).toEqual(["0", "5e307", "1e308"]);
	for (const measure of ["cost", "tokens"] as const) {
		expect(scale(0, measure)).toEqual(scale(1, measure));
		expect(scale(Number.NaN, measure)).toEqual(scale(1, measure));
		for (const peak of [1e-105, 1e-210, Number.MIN_VALUE, 1e308, 1.5e308, Number.MAX_VALUE, Number.POSITIVE_INFINITY]) {
			const { max, labels } = scale(peak, measure);
			expect(max).toBeGreaterThanOrEqual(Math.min(peak, Number.MAX_VALUE));
			expect(max).toBeLessThanOrEqual(Number.MAX_VALUE);
			expect(labels.map(read)).toEqual([0, max / 2, max]);
			if (peak <= 1e308) expect(Math.max(...labels.map((label) => label.length))).toBeLessThanOrEqual(9);
		}
	}
});

const many = (count: number, fields: Partial<RoutingUsageRow>) => Array.from({ length: count }, () => row(fields));

test("many sub-cent amounts add exactly and round once when shown", () => {
	const reported = totals(many(150, { pricing: "reported", costUsd: 0.0001 }));
	expect([reported.reported, reported.cost]).toEqual([0.015, 0.015]);
	expect(costHeadline(reported)).toEqual({ label: "Reported cost, USD", value: "$0.02" });
	const estimated = totals(many(15_000, { pricing: "estimated", costUsd: 0.000001 }));
	expect([estimated.estimated, estimated.cost]).toEqual([0.015, 0.015]);
	expect(costHeadline(estimated)).toEqual({ label: "Estimated cost, USD", value: "$0.02" });
	expect(totalCost(estimated, dollars)).toBe("$0.02 est.");
	expect(dollars(totals(many(3, { pricing: "reported", costUsd: 0.0001 })).cost)).toBe("$0.0003");
});

test("reported and estimated amounts add exactly beside plans and unpriced work", () => {
	const both = [...many(75, { pricing: "reported", costUsd: 0.0001 }), ...many(75, { pricing: "estimated", costUsd: 0.0001 })];
	const exactBoth = totals(both);
	expect([exactBoth.reported, exactBoth.estimated, exactBoth.cost]).toEqual([0.0075, 0.0075, 0.015]);
	expect(costHeadline(exactBoth)).toEqual({ label: "Reported and estimated, USD", value: "$0.02" });
	expect(totalCost(exactBoth, dollars)).toBe("$0.02 est.");
	const mixed = totals([...both, row({ model: plan, pricing: "subscription" }), row({})]);
	expect(mixed.cost).toBe(0.015);
	expect(costHeadline(mixed)).toEqual({ label: "Cost of priced calls, USD", value: "$0.02" });
	expect(totalCost(mixed, dollars)).toBe("$0.02 est.+");
});

test("a total marks an estimate whenever it holds one, and `+` only for missing or incomplete prices", () => {
	const dollars = (value: number) => `$${value.toFixed(2)}`;
	const reported = row({ pricing: "reported", costUsd: 1 });
	const estimated = row({ pricing: "estimated", costUsd: 0.5 });
	expect(totalCost(totals([reported]), dollars)).toBe("$1.00");
	expect(totalCost(totals([reported, estimated]), dollars)).toBe("$1.50 est.");
	expect(totalCost(totals([reported, { ...estimated, partial: true }]), dollars)).toBe("$1.50 est.+");
	expect(totalCost(totals([reported, row({})]), dollars)).toBe("$1.00+");
});

test("a day's model stack and a model's line add the same sub-cent amounts exactly", () => {
	const tiny = many(150, { pricing: "reported", costUsd: 0.0001 });
	const today = daily([...tiny, row({ model: plan, pricing: "subscription" })], "cost", 7, NOW).at(-1)!;
	expect(today.values.get("anthropic/claude-x")).toBe(0.015);
	expect(today.total).toBe(0.015);
	const [line] = ledger(tiny, "cost");
	expect(line!.totals.cost).toBe(0.015);
	expect(totalCost(line!.totals, dollars)).toBe("$0.02");
});

test("a channel's usage adds chat costs exactly and never prices a chat that has none", () => {
	const empty = { totalTokens: 0 };
	expect(channelUsage([])).toBeUndefined();
	expect(channelUsage([undefined, empty])).toBeUndefined();
	const tiny = Array.from({ length: 150 }, () => ({ totalTokens: 10, cost: 0.0001 }));
	expect(channelUsage([...tiny, empty])).toEqual({ tokens: 1500, cost: 0.015, partial: false });
	expect(chatCost(channelUsage(tiny)!.cost)).toBe("$0.015");
	// Counts missing but the provider reported an amount: the amount counts and the tokens say incomplete.
	expect(channelUsage([{ totalTokens: 0, cost: 0.5, partial: true }, { totalTokens: 100, cost: 0.25 }]))
		.toEqual({ tokens: 100, cost: 0.75, partial: true });
	// A partial chat without its cost, or a chat with tokens and no price, leaves the total unpriced.
	expect(channelUsage([{ totalTokens: 0, partial: true }, { totalTokens: 100, cost: 0.25 }]))
		.toEqual({ tokens: 100, cost: undefined, partial: true });
	expect(channelUsage([{ totalTokens: 100 }, { totalTokens: 100, cost: 0.25 }])!.cost).toBeUndefined();
	expect(channelUsage([{ totalTokens: 0, cost: 0 }])).toEqual({ tokens: 0, cost: 0, partial: false });
});

test("a chat's cost is unavailable without a price, zero when free and never rounds a small charge away", () => {
	expect(chatCost(undefined)).toBe("Unavailable");
	expect(chatCost(0)).toBe("$0.00");
	expect(chatCost(0.000002)).toBe("<$0.0001");
	expect(chatCost(0.002)).toBe("$0.002");
	expect(chatCost(1.2345)).toBe("$1.2345");
});

test("one busy route keeps every call, newest first", () => {
	const busy = Array.from({ length: 12_000 }, (_, index) => row({ at: new Date(NOW - index * 1000).toISOString() }));
	const [line] = ledger(busy.toReversed(), "tokens");
	expect(line!.totals.calls).toBe(12_000);
	expect(line!.rows[0]!.at).toBe(busy[0]!.at);
	expect(line!.rows.at(-1)!.at).toBe(busy.at(-1)!.at);
});

// A review receipt is one record of several calls: 4 completed, 2 failed and 1 interrupted on a
// metered route, and 7 on a plan, with tokens and cost already summed across each record's calls.
const review = [
	row({ calls: 4, input: 3000, output: 500, cacheRead: 0, cacheWrite: 0, pricing: "estimated", costUsd: 1.25, work: "review" }),
	row({ calls: 2, input: 800, output: 0, cacheRead: 0, cacheWrite: 0, pricing: "estimated", costUsd: 0.5, work: "review" }),
	row({ calls: 1, input: 200, output: 0, cacheRead: 0, cacheWrite: 0, pricing: "estimated", costUsd: 0.3, work: "review" }),
	row({ calls: 7, model: plan, input: 1000, output: 250, cacheRead: 0, cacheWrite: 0, pricing: "subscription", work: "review" }),
];

test("a receipt's call count is summed, and its tokens and cost count once", () => {
	const sum = totals(review);
	expect(sum).toMatchObject({ records: 4, calls: 14, uncounted: 0, tokens: 5750, subscriptionCalls: 7, subscription: 1250 });
	expect(sum.estimated).toBeCloseTo(2.05, 10);
	const single = totals(review.map((value) => ({ ...value, calls: 1 })));
	expect([single.tokens, single.estimated, single.subscription]).toEqual([sum.tokens, sum.estimated, sum.subscription]);
	const lines = ledger(review, "tokens");
	expect(lines.map((line) => line.totals.calls)).toEqual([7, 7]);
});

test("failed calls on records with no tokens count as unpriced calls", () => {
	const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const sum = totals([row({ calls: 4, pricing: "reported", costUsd: 2.05 }), row({ ...none, calls: 2 }), row({ ...none, calls: 1 })]);
	expect(sum).toMatchObject({ records: 3, calls: 7, unpricedRecords: 2, unpricedCalls: 3, tokens: 200, reported: 2.05, unpriced: 0 });
});

test("a record with no call count is never counted as zero or one call", () => {
	const mixed = [row({ calls: 3, pricing: "reported", costUsd: 0.5 }), row({ calls: null, model: plan, pricing: "subscription" })];
	const sum = totals(mixed);
	expect(sum).toMatchObject({ records: 2, calls: 3, uncounted: 1, subscriptionRecords: 1, subscriptionCalls: 0, partial: 0, tokens: 400 });
	expect(sum.reported).toBe(0.5);
	const lines = ledger(mixed, "tokens");
	expect(lines.find((line) => line.key === "anthropic/claude-x")!.totals).toMatchObject({ calls: 3, uncounted: 0 });
	expect(lines.find((line) => line.key === "claude-code/opus")!.totals).toMatchObject({ records: 1, uncounted: 1 });
});

test("a missing or zero call count never changes what a cost covers", () => {
	const dollars = (value: number) => `$${value.toFixed(2)}`;
	for (const calls of [null, 0, 5]) {
		const sum = totals([row({ calls, pricing: "reported", costUsd: 0.5 })]);
		expect(costHeadline(sum)).toEqual({ label: "Reported cost, USD", value: "$0.50" });
		expect(totalCost(sum, dollars)).toBe("$0.50");
		expect(totalCost(totals([row({ calls, pricing: "subscription" })]), dollars)).toBe("Plan");
	}
	const partial = totals([row({ calls: null, pricing: "reported", costUsd: 0.5, partial: true }), row({ calls: 2 })]);
	expect(partial).toMatchObject({ partial: 1, uncounted: 1, records: 2, calls: 2 });
	expect(totalCost(partial, dollars)).toBe("$0.50+");
});

test("the ledger lists each route once, heaviest first, newest call first", () => {
	const lines = ledger(rows, "tokens");
	expect(lines[0]!.key).toBe("endpoint:studio/llama");
	expect(lines[0]!.rows.map((value) => value.at)).toEqual([at(0), at(10)]);
	expect(lines.find((line) => line.key === "claude-code/opus")!.accounts).toEqual(["work"]);
});

test("a typed decimal reads as written, in plain or exponent form, or not at all", () => {
	expect(["0", ".5", "0.5", "12.", "12.5", "1e-3", "2E3", " 3 "].map(decimalNumber)).toEqual([0, 0.5, 0.5, 12, 12.5, 0.001, 2000, 3]);
	for (const text of ["", "-0.5", "-1", "+1", "0,25", "0x10", "0b1", "Infinity", "1e999", "1e-400", "1e", ".", "1.2.3", "12%", "1 000"]) {
		expect(decimalNumber(text)).toBeNaN();
	}
});

test("a typed token count is a safe whole number in digits, or not at all", () => {
	expect(["0", "4096", "007", " 8 "].map(wholeNumber)).toEqual([0, 4096, 7, 8]);
	for (const text of ["", "1.5", "-1", "1e3", "0x10", "1,000", "9007199254740993", "15 tokens"]) {
		expect(wholeNumber(text)).toBeNaN();
	}
});

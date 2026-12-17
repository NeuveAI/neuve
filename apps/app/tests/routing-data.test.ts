// Why: the usage view must not blur what a total stands for. A reported charge, an estimate from
// entered rates (an explicit zero included), plan usage and unpriced work stay apart, incomplete
// records are counted, and filters and days select exactly the calls they name.
import { expect, test } from "bun:test";

import type { RoutingUsageRow } from "@ace/host/protocol";

import { costHeadline, daily, day, decisionLines, dollars, filterRows, ledger, series, totalCost, totals, type UsageFilter } from "../src/routing-data";

const NOW = Date.parse("2026-12-16T12:00:00");
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
const local = { provider: "endpoint:studio:0a1b2c3d4e5f60718293", modelId: "llama" };
const api = { provider: "anthropic", modelId: "claude-x" };
const plan = { provider: "claude-code", modelId: "opus" };

function row(fields: Partial<RoutingUsageRow>): RoutingUsageRow {
	return {
		at: at(0),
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
		calls: 4,
		tokens: 800,
		input: 400,
		output: 200,
		cacheRead: 120,
		cacheWrite: 80,
		reported: 0.5,
		reportedCalls: 1,
		estimated: 0,
		estimatedCalls: 1,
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
	expect(totalCost(totals(rows), dollars)).toBe("$0.50+");
});

test("filters select by period, work, workspace, model and account", () => {
	expect(filterRows(rows, { ...all, period: 7 }, NOW)).toHaveLength(3);
	expect(filterRows(rows, { ...all, work: "review" }, NOW)).toEqual([rows[2]!]);
	expect(filterRows(rows, { ...all, workspace: "ace" }, NOW)).toEqual([rows[3]!]);
	expect(filterRows(rows, { ...all, model: "endpoint:studio/llama" }, NOW)).toEqual([rows[1]!, rows[3]!]);
	expect(filterRows(rows, { ...all, account: "work" }, NOW)).toEqual([rows[2]!]);
});

test("each day holds its own calls, and the lightest routes fold into one series", () => {
	const lines = series(rows, "tokens", 1);
	expect(lines).toEqual([{ key: "endpoint:studio/llama", model: local }, { key: "" }]);
	const bars = daily(rows, lines, "tokens", 7, NOW);
	expect(bars).toHaveLength(7);
	expect(bars.at(-1)).toMatchObject({ date: day(NOW), total: 400 });
	expect(bars.at(-1)!.values.get("")).toBe(200);
	expect(bars.at(-3)!.total).toBe(200);
});

test("cost series leave out routes with no price", () => {
	expect(series(rows, "cost").map((line) => line.key)).toEqual(["anthropic/claude-x"]);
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
	expect(costHeadline(totals([row({ pricing: "reported", costUsd: 1 })])).label).toBe("Charged, USD");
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
	expect(costHeadline(partial).label).not.toBe("Charged, USD");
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

test("one busy route keeps every call, newest first", () => {
	const busy = Array.from({ length: 12_000 }, (_, index) => row({ at: new Date(NOW - index * 1000).toISOString() }));
	const [line] = ledger(busy.toReversed(), "tokens");
	expect(line!.totals.calls).toBe(12_000);
	expect(line!.rows[0]!.at).toBe(busy[0]!.at);
	expect(line!.rows.at(-1)!.at).toBe(busy.at(-1)!.at);
});

test("the ledger lists each route once, heaviest first, newest call first", () => {
	const lines = ledger(rows, "tokens");
	expect(lines[0]!.key).toBe("endpoint:studio/llama");
	expect(lines[0]!.rows.map((value) => value.at)).toEqual([at(0), at(10)]);
	expect(lines.find((line) => line.key === "claude-code/opus")!.accounts).toEqual(["work"]);
});

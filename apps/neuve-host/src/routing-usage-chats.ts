import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { NativeDiagnostic, nativeResponse, NativeTurns } from "@ace/channel/native-usage";
import { AccountName, accountForProvider } from "@neuve/runtime/account";
import { isEndpoint, recordedCost } from "@neuve/runtime/routing";
import { amounts, attribution, count, fields, model, Projection, tokens, total, type Tokens } from "./routing-usage-rows";

// pi keeps one assistant entry per response. Select the accounting fields, never message or tool content.
const entries = `SELECT conversation_id AS chat,
	CASE json_extract(record, '$.kind')
	WHEN 'neuve.auxiliary-usage' THEN record -> '$.data'
	ELSE json_object(
		'at', record -> '$.model[0].timestamp', 'work', 'chat',
		'model', json_object('provider', record -> '$.model[0].provider', 'modelId', record -> '$.model[0].model'),
		'actualModel', record -> '$.model[0].responseModel', 'account', record -> '$.model[0].neuveAccount',
		'subscription', record -> '$.model[0].neuveSubscription',
		'api', record -> '$.model[0].api', 'response', record -> '$.model[0].responseId',
		'usage', record -> '$.model[0].usage', 'decision', record -> '$.model[0].neuveRoute',
		'diagnostics', (SELECT json_group_array(json(value)) FROM json_each(record, '$.model[0].diagnostics')
			WHERE type = 'object' AND json_extract(value, '$.type') IN ('neuve.turn', 'neuve.usage')))
	END AS data FROM entries
	WHERE json_extract(record, '$.kind') IN ('pi.assistant', 'neuve.auxiliary-usage') ORDER BY id`;

// pi.usage checkpoints on every update. It includes compaction and legacy captions with no corresponding entry.
const ledgers = `SELECT d.owner_id AS chat, r.kind, r.content
	FROM documents d JOIN document_revisions r ON r.document_id = d.id
	WHERE d.kind IN ('pi.usage', json_quote('pi.usage')) AND d.retired_at IS NULL
	AND r.seq = (SELECT max(seq) FROM document_revisions WHERE document_id = d.id)`;

const at = count.max(8_640_000_000_000_000).transform(stamp => new Date(stamp).toISOString());
const piUsage = tokens.extend({ cost: z.object({ total: z.number().nonnegative(), neuvePriced: z.boolean().optional() }).optional() });
const entry = attribution.extend({
	at, work: z.enum(["chat", "caption", "recap"]),
	api: z.string().nullish(), response: z.string().nullish(), subscription: z.boolean().nullish(),
	usage: piUsage.nullish().transform(value => value ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: undefined }),
	decision: z.unknown().optional(), diagnostics: z.array(NativeDiagnostic).default([]),
});
const ledger = z.object({ models: z.record(z.string(), piUsage), tools: z.record(z.string(), piUsage) });
type Row = Parameters<Projection["add"]>[0];
const missing = "Some chat usage could not be read.";

function emit(report: Projection, row: Row) {
	if (total(row) === 0 || (isEndpoint(row.model.provider) && (!row.output || !row.input && !row.cacheRead && !row.cacheWrite))) {
		report.gaps.add("Some calls did not report complete token counts.");
		row.partial = true;
	}
	report.add(row);
}

export function chatUsage(
	database: DatabaseSync, report: Projection, label: string, lastActivity: number, seen: ReadonlySet<string>,
) {
	const accounted = new Map<string, Tokens & { costUsd: number }>();
	const responses = new Set<string>();
	const turns = new NativeTurns<Row>((row, event) => ({
		...row, ...amounts(event.details.usage), calls: event.details.scope === "request" ? 1 : null,
		at: new Date(event.timestamp).toISOString(), costUsd: event.details.costUsd,
		actualModel: attribution.shape.actualModel.parse(event.details.model) ?? row.actualModel,
	}));
	const last = new Map<number, string>();
	for (const { chat, data } of database.prepare(entries).iterate()) {
		const call = typeof data === "string" && entry.safeParse(JSON.parse(data)).data;
		if (typeof chat !== "number" || !call) {
			report.gaps.add(missing);
			continue;
		}
		last.set(chat, call.at);
		const { provider, modelId } = call.model;
		const key = call.work === "chat" ? chat + "/models/" + provider + "/" + modelId : chat + "/tools/caption";
		const held = accounted.get(key) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
		for (const field of fields) held[field] += call.usage[field];
		held.costUsd += call.usage.cost?.total ?? 0;
		accounted.set(key, held);

		const native = call.api === "neuve-runtime";
		const response = native ? nativeResponse(provider, modelId, call.account, call.response)
			: call.response && JSON.stringify([provider, modelId, call.account, call.response, call.at]);
		if (response) {
			if (seen.has(response) || responses.has(response)) continue;
			responses.add(response);
		}
		const row: Row = {
			work: call.work, at: call.at, model: call.model, actualModel: call.actualModel, decision: call.decision,
			...call.usage, label, calls: native ? null : 1,
			account: call.account ?? AccountName.safeParse(accountForProvider(provider) ?? (native ? provider : undefined)).data,
			costUsd: recordedCost(call.usage.cost),
			subscription: native || call.subscription || call.api === "openai-codex-responses",
		};
		if (native && call.diagnostics.length) turns.add(chat, row, call.diagnostics);
		else {
			if (native) {
				row.partial = true;
				report.gaps.add("Earlier subscription messages may omit requests and retries.");
			}
			emit(report, row);
		}
	}
	for (const { rows, mixed, partial } of turns.reports()) {
		if (mixed) report.gaps.add("Some turns reported both request and turn counts. Only the turn counts are shown.");
		if (partial) report.gaps.add("Some turns have only per-message usage. Internal retries may be missing.");
		for (const row of rows) emit(report, partial ? { ...row, partial: true } : row);
	}

	for (const { chat, kind, content } of database.prepare(ledgers).iterate()) {
		const state = kind === "base" && typeof content === "string" && ledger.safeParse(JSON.parse(content)).data;
		if (typeof chat !== "number" || !state) {
			report.gaps.add(missing);
			continue;
		}
		for (const bucket of ["models", "tools"] as const) {
			for (const [key, usage] of Object.entries(state[bucket])) {
				const previous = accounted.get(chat + "/" + bucket + "/" + key);
				for (const field of fields) usage[field] -= previous?.[field] ?? 0;
				if (fields.some(field => usage[field] < 0)) {
					report.gaps.add("Some chat totals disagree with recorded calls. The calls are shown.");
					continue;
				}
				if (!total(usage)) continue;
				const auxiliary = bucket === "tools";
				const slash = key.indexOf("/");
				const ref = auxiliary ? { provider: "unknown", modelId: "unknown" }
					: model.safeParse({ provider: key.slice(0, slash), modelId: key.slice(slash + 1) }).data;
				const stamp = last.get(chat) ?? at.safeParse(lastActivity).data;
				if (!stamp || !ref || (auxiliary ? key !== "caption" : slash < 1)) {
					report.gaps.add(missing);
					continue;
				}
				const cost = (usage.cost?.total ?? 0) - (previous?.costUsd ?? 0);
				report.add({
					label, model: ref, work: auxiliary ? "caption" : "chat",
					at: stamp, ...usage, calls: null, costUsd: cost > 0 ? cost : null, partial: true,
				});
				report.gaps.add("Undated compaction and earlier caption or recap totals are included on the chat’s last known day.");
			}
		}
	}
	return responses;
}

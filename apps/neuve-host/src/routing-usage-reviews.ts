import type { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { z } from "zod";
import { Identity, Store } from "@neuve/records-core";
import { matchesCompletedCalls, ModelCallAttempts, RunReceipt, StoreVersions } from "@neuve/records-schema";
import { fields } from "@ace/channel/native-usage";
import { amounts, attribution, Projection, total } from "./routing-usage-rows";

// The run projection selects one canonical receipt. Only unfinished runs need their stages.
// Each attempts event is joined at exactly that level by the harness's idempotency key.
const reviews = `WITH owned AS (SELECT value AS id FROM json_each(?)),
	sources AS (
		SELECT run_id, cycle_id, event_id, NULL AS agent, ended_at AS ended FROM projection_runs
		UNION ALL
		SELECT s.run_id, s.cycle_id, min(s.event_id), s.agent, NULL FROM projection_stages s
		WHERE NOT EXISTS (SELECT 1 FROM projection_runs r WHERE r.run_id = s.run_id)
		GROUP BY s.run_id, s.cycle_id, s.agent
	)
	SELECT coalesce(s.ended, e.occurred_at) AS at, s.agent IS NOT NULL AS partial,
		coalesce(e.envelope ->> '$.payload.route.deployment', e.envelope ->> '$.payload.route.provider',
			q.envelope ->> '$.payload.pipeline.config.decision.model.provider', q.envelope ->> '$.payload.pipeline.config.route.provider') AS provider,
		coalesce(e.envelope ->> '$.payload.route.model', q.envelope ->> '$.payload.pipeline.config.route.model') AS model,
		e.envelope ->> '$.payload.route.actualModel' AS actualModel,
		coalesce(e.envelope ->> '$.payload.route.account.name', q.envelope ->> '$.payload.pipeline.config.route.account.name') AS account,
		coalesce(e.envelope ->> '$.payload.route.account.kind', q.envelope ->> '$.payload.pipeline.config.route.account.kind') AS kind,
		e.envelope ->> '$.payload.route.credentialSource' = 'neuve-sign-in' AS signed,
		q.envelope -> '$.payload.pipeline.config.decision' AS decision,
		CASE WHEN s.agent IS NULL THEN e.envelope -> '$.payload.totals' ELSE e.envelope -> '$.payload' END AS counts,
		attempt.envelope -> '$.payload' AS attempts
	FROM sources s JOIN events e ON e.id = s.event_id
	LEFT JOIN events q ON q.id = s.run_id AND q.kind = 'review.requested@1'
	LEFT JOIN projection_actors a ON a.actor_id = q.actor_id
	LEFT JOIN events attempt ON attempt.kind = 'model.calls-counted@2'
		AND attempt.idempotency_key = 'review:' || s.run_id || ':calls:v2:' || coalesce(s.agent, 'run')
		AND attempt.envelope ->> '$.attribution.runId' = s.run_id
	WHERE (a.harness IS NOT ? OR a.session_id IN (SELECT id FROM owned))
	AND NOT EXISTS (SELECT 1 FROM projection_review_origins o WHERE o.cycle_id = s.cycle_id
		AND o.channel IS NOT NULL AND o.channel NOT IN (SELECT id FROM owned))`;

const counts = RunReceipt.shape.totals.omit({ retries: true }).strip();
const failures = ModelCallAttempts.strip();
const date = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
const missing = "Some review usage could not be read.";

export function reviewUsage(database: DatabaseSync, report: Projection, channels: readonly string[]) {
	const versions = database.prepare(`SELECT max(migration_id) AS schemaVersion,
		(SELECT value FROM records_meta WHERE key = 'projector_version') AS projectorVersion,
		(SELECT value FROM records_meta WHERE key = 'min_writer_version') AS minWriterVersion FROM records_migrations`).get();
	Effect.runSync(Store.checkVersions(StoreVersions.parse(versions)));
	for (const source of database.prepare(reviews).iterate(JSON.stringify(channels), Identity.ACE_CHANNEL_HARNESS)) {
		const { provider, model, actualModel, account, kind, signed, decision } = source;
		const at = date.safeParse(source.at).data;
		const route = attribution.safeParse({ model: { provider, modelId: model }, actualModel, account }).data;
		const complete = typeof source.counts === "string" && counts.safeParse(JSON.parse(source.counts)).data;
		if (!at || !route || !complete) {
			report.gaps.add(missing);
			continue;
		}
		const bundled = provider === "claude" || kind === "claude-subscription";
		const signedIn = !bundled && (signed === 1 || kind === "chatgpt-subscription");
		const base = {
			...route, at, work: "review" as const,
			decision: typeof decision === "string" ? JSON.parse(decision) : undefined,
		};
		const add = (
			label: string, calls: number, usage: typeof complete.usage, costUsd: number | null,
			part?: ModelCallAttempts["completedMeasured"] | ModelCallAttempts["subscription"], subscription = signedIn,
		) => {
			const measured = amounts(usage);
			if (part) {
				const covered = part.usage ?? usage;
				if (!("costUsd" in part)) add(label, part.calls, covered, null, undefined, true);
				else if (part.calls) add(label, part.calls, covered, part.costUsd);
				const included = amounts(covered);
				for (const key of fields) measured[key] -= included[key];
				calls -= part.calls;
				costUsd = null;
			}
			if (!calls && !total(measured)) return;
			const incomplete = (!!part && "costUsd" in part) || !total(measured) || (complete.costUsd !== null && !subscription && costUsd === null);
			if (incomplete) report.gaps.add("Some review attempts have incomplete usage.");
			if (source.partial) report.gaps.add("Reviews without a receipt include only recorded stages.");
			report.add({ ...base, label, subscription, ...measured, calls: calls || null, costUsd, partial: !!source.partial || incomplete });
		};
		const counters = typeof source.attempts === "string" && failures.safeParse(JSON.parse(source.attempts)).data;
		const more = counters && (bundled || !counters.subscription) && matchesCompletedCalls(counters, complete) ? counters : undefined;
		if (source.attempts && !more) report.gaps.add(missing);
		// Claude counts completed calls separately but its usage already covers all attempts in the turn.
		const extra = bundled && more ? more.failedModelCalls + more.abortedModelCalls : 0;
		add("Review", complete.modelCalls + extra, complete.usage, bundled ? null : complete.costUsd,
			bundled ? more?.subscription : more?.completedMeasured);
		if (!more || bundled) continue;
		add("Failed review calls", more.failedModelCalls, more.failedUsage, more.failedCostUsd, more.failedMeasured);
		add("Interrupted review calls", more.abortedModelCalls, more.abortedUsage, more.abortedCostUsd, more.abortedMeasured);
	}
}

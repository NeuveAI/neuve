import { useSyncExternalStore } from "react";

import { freshReport, remainingPercent } from "@neuve/runtime/allowance";
import type { AccountStatus, LimitWindow } from "@neuve/runtime/status";

import { accountDescription, accountsCopy, accountTime, currentLimits } from "./accounts-copy";
import { host } from "./host";
import { Status } from "./settings-layout";

const ago = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** How old a report is in its largest whole unit, such as `2 minutes ago` or `yesterday`. */
export function age(at: string, now = Date.now()) {
	const minutes = Math.round((Date.parse(at) - now) / 60_000);
	if (Math.abs(minutes) < 60) return ago.format(minutes, "minute");
	const hours = Math.round(minutes / 60);
	return Math.abs(hours) < 24 ? ago.format(hours, "hour") : ago.format(Math.round(hours / 24), "day");
}

/**
 * A share left as text that never shows more than was reported: at most three decimals, cut toward
 * zero, and a positive share too small for them reads as <0.001%.
 */
function leftText(left: number) {
	if (left > 0 && left < 0.001) return "<0.001% left";
	const [whole, fraction = ""] = String(left).split(".");
	const kept = fraction.slice(0, 3).replace(/0+$/, "");
	return `${whole}${kept && `.${kept}`}% left`;
}

/**
 * What a window has left and how current that is, as text a person and a test can read alike.
 * `left` is the exact percentage the host's selector compares; `stale` matches its freshness rule.
 */
export function windowFacts(window: LimitWindow, now = Date.now()) {
	const left = window.utilization === undefined ? undefined : remainingPercent(window.utilization);
	const stale = !freshReport(window.observedAt, now);
	return {
		label: accountsCopy.windows[window.window] + (window.model ? ` (${window.model})` : ""),
		left,
		amount: window.status === "rejected" ? "Limit reached" : left === undefined ? "No amount reported" : leftText(left),
		freshness: !window.observedAt
			? "Not reported"
			: Date.parse(window.observedAt) > now
			? "Out of date, report time is in the future"
			: `${stale ? "Out of date, reported" : "Reported"} ${age(window.observedAt, now)}`,
		stale,
	};
}

/** Account-wide windows, which count all of an account's work, inside Ace or not. */
export function LimitsView({ now = Date.now() }: { now?: number }) {
	const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
	const open = useSyncExternalStore(host.subscribe, () => host.status === "open");
	return <Limits accounts={accounts} loading={open && accounts === undefined} now={now} />;
}

export function Limits({ accounts, loading, now = Date.now() }: {
	accounts: readonly AccountStatus[] | undefined;
	loading?: boolean;
	now?: number;
}) {
	if (loading) return <Status>Loading…</Status>;
	const shown = (accounts ?? []).filter((account) =>
		account.limits.length || account.kind === "claude-subscription" || account.kind === "chatgpt-subscription"
	);
	if (!shown.length) return <Status>No account reports limits.</Status>;
	return (
		<div className="flex flex-col gap-6">
			{shown.map((account) => {
				const windows = currentLimits(account.limits, now);
				const kind = shown.filter((value) => value.kind === account.kind).length > 1;
				const label = kind
					? `${accountsCopy.providers[account.kind]} · ${account.name}`
					: accountsCopy.providers[account.kind];
				return (
					<section key={`${account.kind}:${account.name}`} aria-label={label} className="flex flex-col gap-2">
						<div className="flex flex-wrap items-baseline justify-between gap-x-4">
							<h3 className="text-sm font-medium">{label}</h3>
							<p className="text-xs text-muted-foreground">{accountDescription(account.kind, account.signIn)}</p>
						</div>
						{windows.length
							? windows.map((window, index) => <Window key={index} window={window} now={now} />)
							: <Status>No current window reported.</Status>}
					</section>
				);
			})}
		</div>
	);
}

function Window({ window, now }: { window: LimitWindow; now: number }) {
	const facts = windowFacts(window, now);
	const used = window.status === "rejected" ? 100 : facts.left === undefined ? undefined : 100 - facts.left;
	const track = "col-span-2 h-1.5 overflow-hidden rounded-full bg-muted @md:col-span-1";
	return (
		<div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 text-xs @md:grid-cols-[9rem_minmax(0,1fr)_6rem]">
			<span>{facts.label}</span>
			<span
				className={`tabular-nums @md:order-last @md:text-right ${window.status === "rejected" ? "text-destructive" : ""}`}
			>
				{facts.amount}
			</span>
			{used === undefined ? <span aria-hidden className={track} /> : (
				<span
					role="meter"
					aria-label={`${facts.label} used`}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={used}
					className={track}
				>
					<span
						className={`block h-full rounded-full ${
							window.status === "rejected" || used >= 90
								? "bg-destructive"
								: window.status === "warning" || used >= 75
								? "bg-warning"
								: "bg-foreground/70"
						}`}
						style={{ width: `${used}%` }}
					/>
				</span>
			)}
			<span className="col-span-2 text-muted-foreground @md:col-start-2 @md:col-end-4">
				{window.resetsAt && (
					<>
						Resets <time dateTime={window.resetsAt}>{accountTime(window.resetsAt)}</time>
						{" · "}
					</>
				)}
				<span className={facts.stale ? "text-warning-strong" : undefined}>{facts.freshness}</span>
			</span>
		</div>
	);
}

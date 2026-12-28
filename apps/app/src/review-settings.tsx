import { useEffect, type ReactNode } from "react";

import { Button, Switch } from "@ace/ui";
import type { ReviewSetting, ReviewSettings } from "@ace/host/extension-protocol";
import type { Settings } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { settingsVersionFact, statusFact, useHostFact } from "./host-facts";
import { Group, Problem, Row, Status, TextRow } from "./settings-layout";

const MIN_DEADLINE = 10;
const MAX_DEADLINE = 30;

/** The whole minutes in `text`, within the deadlines the host accepts. */
function deadlineOf(text: string) {
	const minutes = Number(text);
	if (/^\d+$/.test(text) && minutes >= MIN_DEADLINE && minutes <= MAX_DEADLINE) return minutes;
	throw new Error(`Enter a whole number of minutes from ${MIN_DEADLINE} to ${MAX_DEADLINE}.`);
}

type Toggle = Extract<ReviewSetting, { value: boolean }>["key"];

/** A switch's words. Both are opt-in, and both depend on hybrid search being set up. */
const toggles: { key: Toggle; field: "prepare" | "hybridSearch"; id: string; label: string; about: string }[] = [
	{
		key: "search.hybrid.prepare",
		field: "prepare",
		id: "review-prepare",
		label: "Prepare new commits for hybrid search",
		about: "For commits captured from now on. Local models prepare each one, which can take minutes to hours. Commits already captured stay as they are.",
	},
	{
		key: "review.hybridSearch",
		field: "hybridSearch",
		id: "review-hybrid",
		label: "Use prepared excerpts in new reviews",
		about: "Reviews use only excerpts already prepared, and never search. If no changed hunk in the requested range has one, the review is refused. Excerpts for some hunks are enough to start.",
	},
];

/**
 * The last read of the review options. Reading again, or failing to, keeps the last answer, so a
 * failure never shows the defaults as if they were saved.
 */
type Read =
	| { at: "reading"; options?: ReviewSettings }
	| { at: "read"; options: ReviewSettings }
	| { at: "failed"; options?: ReviewSettings; error: string };

/**
 * The review options new Neuve reviews start with. Only the host's own owner can read or change them,
 * one at a time, and each change shows the options the host answers with.
 */
export function ReviewOptions({ settings, active, offline }: {
	settings?: Settings;
	active: boolean;
	offline: boolean;
}) {
	const owner = !!settings?.canManageSandboxes;
	const status = useHostFact(statusFact);
	const version = useHostFact(settingsVersionFact);
	const [read, setRead] = useLocalAtom<Read>(() => ({ at: "reading" }));
	const [retry, setRetry] = useLocalAtom(() => 0);
	/** The option being saved. Others wait, since each answer replaces all of them. */
	const [saving, setSaving] = useLocalAtom<ReviewSetting["key"] | undefined>(() => undefined);
	const [refused, setRefused] = useLocalAtom<{ key: Toggle; error: string } | undefined>(() => undefined);

	useEffect(() => {
		if (!owner || !active || status !== "open") return;
		let current = true;
		setRead(({ options }) => ({ at: "reading", options }));
		host.request<ReviewSettings>({ op: "review-settings" }).then(
			(options) => current && setRead({ at: "read", options }),
			(error: Error) => current && setRead(({ options }) => ({ at: "failed", options, error: error.message })),
		);
		return () => {
			current = false;
		};
	}, [owner, active, status, version, retry]);

	if (!settings) return null;
	if (!owner) {
		return (
			<Group title="Reviews">
				<Row
					label="Review options"
					description="Only this host's owner can change them."
				/>
			</Group>
		);
	}

	const { options } = read;
	const reading = read.at === "reading";
	const locked = !options || offline || !!saving;

	async function change(setting: ReviewSetting) {
		setSaving(setting.key);
		try {
			const options = await host.request<ReviewSettings>({ op: "review-settings", change: setting });
			setRead({ at: "read", options });
		} finally {
			setSaving(undefined);
		}
	}

	async function toggle(key: Toggle, value: boolean) {
		setRefused(undefined);
		try {
			await change({ key, value });
		} catch (error) {
			setRefused({ key, error: (error as Error).message });
		}
	}

	const unavailable = options && !options.hybridAvailable;
	const again = (label: ReactNode) => (
		<Button variant="outline" disabled={offline || reading} onClick={() => setRetry((value) => value + 1)}>
			{reading ? "Reading…" : label}
		</Button>
	);

	return (
		<Group title="Reviews">
			{unavailable && (
				<Row
					id="hybrid-setup-label"
					label="Hybrid search isn't set up"
					description={
						<span id="hybrid-setup-about">
							Neuve can't use its setup files. They may be missing or not match the configuration, so
							neither option can be turned on. Check search.hybrid in Neuve's settings, then refresh.
						</span>
					}
				>
					{again("Refresh")}
				</Row>
			)}
			{toggles.map(({ key, field, id, label, about }) => {
				const on = !!options?.[field];
				return (
					<Row
						key={key}
						id={`${id}-label`}
						label={label}
						description={<span id={`${id}-about`}>{about}</span>}
						footer={refused?.key === key && <Problem>{refused.error}</Problem>}
					>
						<Switch
							aria-labelledby={`${id}-label`}
							aria-describedby={`${id}-about${unavailable ? " hybrid-setup-about" : ""}`}
							checked={on}
							// Without hybrid search set up an option can't be turned on, but one that is on can be turned off.
							disabled={!options || offline || (unavailable && !on)}
							readOnly={!!saving}
							onCheckedChange={(value) => void toggle(key, value)}
						/>
					</Row>
				);
			})}
			<TextRow
				label="Review deadline (minutes)"
				description={`For new reviews. A whole number from ${MIN_DEADLINE} to ${MAX_DEADLINE}, ${MIN_DEADLINE} by default.`}
				inputMode="numeric"
				className="h-7 w-24 text-xs tabular-nums"
				saved={options && String(options.deadline)}
				disabled={locked}
				onSave={(value) => change({ key: "review.deadline", value: deadlineOf(value) })}
			/>
			{/* Offline, the page itself says it is waiting for the host. */}
			{!offline && (read.at === "failed" || (!options && reading)) && (
				<div className="flex flex-col items-start gap-2 py-3">
					{read.at === "failed"
						? (
							<>
								<Problem>{read.error}</Problem>
								{again("Try again")}
							</>
						)
						: <Status>Loading…</Status>}
				</div>
			)}
		</Group>
	);
}

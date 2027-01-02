import { useEffect, useEffectEvent, useSyncExternalStore } from "react";

import { desktop } from "./desktop";
import { host } from "./host";
import { hosted } from "./hosted";

const SECTIONS = ["general", "neuve", "providers", "routing", "plugins", "team", "beta", "host", "computer", "updates"] as const;
export type Section = (typeof SECTIONS)[number];

/** Whether Settings has this section here: a hosted service's own settings belong to whoever runs it, and two are the desktop app's. */
export const has = (section: Section) =>
	hosted ? section === "general" : !!desktop || (section !== "computer" && section !== "updates");

/** The section the address names as `#settings/team`, or General for one that isn't here. Nothing on any other page. */
function read(): Section | undefined {
	const [page, name] = window.location.hash.slice(1).split("/");
	if (page !== "settings") return;
	return SECTIONS.find((section) => section === name && has(section)) ?? "general";
}

function subscribe(listener: () => void) {
	window.addEventListener("popstate", listener);
	return () => window.removeEventListener("popstate", listener);
}

/** The open section of Settings. The address holds it, so Back, a reload and a link all find it. */
export const useSettingsSection = () => useSyncExternalStore(subscribe, read);

/**
 * Closes a dialog with the section of Settings it opened in. `close` is what Escape calls, which may
 * refuse while the dialog works. One that opened elsewhere stays.
 */
export function useClosesWithSection(open: boolean, close: () => void) {
	const leave = useEffectEvent(close);
	useEffect(() => {
		const from = open && read();
		if (!from) return;
		return subscribe(() => {
			if (read() !== from) leave();
		});
	}, [open]);
}

function go(hash: string) {
	if (window.location.hash === hash) return;
	window.history.pushState(null, "", window.location.pathname + window.location.search + hash);
	window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Opens Settings at a section, or at the one that helps first: the host's own while it can't be reached. */
export function openSettings(section: Section = hosted || host.status === "open" ? "general" : "host") {
	go(`#settings/${section}`);
}

/** Goes back to the page Settings was opened over. */
export function leaveSettings() {
	if (read()) go("");
}

import { useEffect, useSyncExternalStore } from "react";

import type { Compute } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { hosted } from "./hosted";

/** The cloud compute beta's settings; an older or remote host refuses and leaves it off. */
export function useCompute(): { compute?: Compute; error?: string } {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [result, setResult] = useLocalAtom<{ compute?: Compute; error?: string }>(() => ({}));
	useEffect(() => {
		if (status !== "open" || hosted) return;
		let active = true;
		host.request<Compute>({ op: "compute" }).then(
			(compute) => active && setResult({ compute }),
			(error: Error) => active && setResult({ error: error.message }),
		);
		return () => {
			active = false;
		};
	}, [status, version]);
	return result;
}

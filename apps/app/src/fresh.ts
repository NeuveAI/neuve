import { atom, useAtom } from "jotai";
import { useEffect, useMemo } from "react";

/** People signal every few seconds while they type or point; one this old has stopped. */
const STALE = 5000;

/** The signals sent within the last few seconds, read again as each goes stale. */
export function useFresh<Signal>(signals: Record<string, Signal>, at: (signal: Signal) => number): [string, Signal][] {
	const [now, setNow] = useAtom(useMemo(() => atom(Date.now()), []));
	const fresh = Object.entries(signals).filter(([, signal]) => at(signal) > now - STALE);
	const next = Math.min(...fresh.map(([, signal]) => at(signal) + STALE));
	useEffect(() => {
		if (next === Infinity) return;
		const timer = setTimeout(() => setNow(Date.now()), next - Date.now());
		return () => clearTimeout(timer);
	}, [next, setNow]);
	return fresh;
}

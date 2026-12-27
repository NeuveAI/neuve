import { atom } from "jotai";
import { useAtomValueRawSync, useSetAtom } from "jotai/react";
import { useMemo } from "react";

/** The value and setter of an atom owned by one mounted component. A write made while it mounts is not missed. */
export function useLocalAtom<Value>(create: () => Value) {
	const source = useMemo(() => atom(create()), []);
	return [useAtomValueRawSync(source), useSetAtom(source)] as const;
}

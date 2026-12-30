import { atom, useAtom } from "jotai";
import { type ComponentType, useEffect } from "react";
import { Button } from "@ace/ui";

import { Note } from "./note";

/**
 * A tab's view whose code loads when the first such tab opens. If it can't load, as when Neuve was
 * updated under an open page, every such tab says so and offers a reload. React's `lazy` keeps its
 * placeholder up for 300 ms and takes the whole page down on failure.
 */
export function late<Props extends object>(name: string, load: () => Promise<ComponentType<Props>>) {
	const loaded = atom<{ View: ComponentType<Props> } | "failed" | undefined>(undefined);
	return function Late(props: Props) {
		const [state, setState] = useAtom(loaded);
		useEffect(() => {
			if (!state) load().then((View) => setState({ View }), () => setState("failed"));
		}, []);
		if (state === "failed") {
			return (
				<Note>
					<p>
						{name} couldn't load.{" "}
						<Button variant="link" className="h-auto px-0 text-sm text-foreground underline" onClick={() => location.reload()}>Reload</Button>
					</p>
				</Note>
			);
		}
		return state && <state.View {...props} />;
	};
}

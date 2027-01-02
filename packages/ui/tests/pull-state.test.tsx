import "./canvas";

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { PullChip } from "../src/components/diff/diff-actions";
import type { PullState } from "../src/components/pull-state";
import { BuildCard } from "../src/components/requests/build";
import { SessionDetailsView } from "../src/components/session-details/session-details";

const STATES: PullState[] = ["open", "draft", "closed", "merged"];
const pull = (state: PullState) => ({ number: 407, title: "Stop the retries", url: "https://github.com/a/b/pull/407", state, checks: [] });

/** The pull request's link in each place that shows one: its name, and what its icon draws and in which color. */
const PLACES = {
	diff: (state: PullState) => <PullChip pull={pull(state)} />,
	details: (state: PullState) => <SessionDetailsView pull={pull(state)} onClose={() => {}} />,
	"a plan in the details": (state: PullState) => <SessionDetailsView plans={[{ id: "p", title: "Retry", pull: pull(state) }]} onClose={() => {}} />,
	"the build card": (state: PullState) => <BuildCard view={{ status: "Working", agents: [], pull: pull(state) } as never} width={400} fold={{ key: "b", open: true }} />,
};
function link(html: string) {
	const [, name, icon] = html.match(/<a [^>]*aria-label="(Pull request[^"]*)"[^>]*>.*?(<svg.*?<\/svg>)/)!;
	return { name, shape: icon!.replace(/ class="[^"]*"/, ""), color: icon!.match(/text-[a-z-]+/)![0] };
}

// Why: a state told by color alone is lost to whoever can't tell the colors apart, and one drawn
// differently in two places reads as two states.
test("each state of a pull request has a shape and a name of its own, the same wherever it shows", () => {
	const seen = STATES.map((state) => Object.values(PLACES).map((place) => link(renderToStaticMarkup(place(state)))));
	for (const [index, places] of seen.entries()) {
		for (const { name } of places) expect(name).toStartWith(`Pull request #407, ${STATES[index]}`);
		expect(new Set(places.map(({ shape, color }) => `${shape} ${color}`)).size).toBe(1);
	}
	expect(new Set(seen.map(([first]) => first!.shape)).size).toBe(STATES.length);
});

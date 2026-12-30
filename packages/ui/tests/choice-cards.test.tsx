// Why: the browser lets one name hold one choice, so two groups in a form must not share a name, or
// choosing in one would undo the other.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ChoiceCards } from "../src/ui/choice-card";

test("two groups of cards each keep a choice of their own", () => {
	const group = (label: string) => (
		<ChoiceCards label={label} value="a" choices={[{ value: "a", title: "A" }, { value: "b", title: "B" }]} onValueChange={() => {}} />
	);
	const names = [...renderToStaticMarkup(<>{group("One")}{group("Two")}</>).matchAll(/ name="([^"]+)"/g)].map(([, name]) => name);
	expect(names).toHaveLength(4);
	expect(names[0]).toBe(names[1]!);
	expect(names[2]).toBe(names[3]!);
	expect(names[0]).not.toBe(names[2]!);
});

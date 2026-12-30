import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";

// The box alone, as the whole library is slow to bundle.
import { ChatComposer } from "../../../packages/ui/src/components/composer/chat-composer";

const AGENTS = ["reviewer-api", "reviewer-ui", "implementer-packages-ui-src-components-rich-text-text-editor-ts"].map((name, chat) => ({ id: `${chat}`, name, agent: { chat, name, state: "running" as const } }));

const element = document.createElement("main");
element.style.cssText = "position: fixed; inset: 0; display: flex; flex-direction: column; justify-content: space-around; padding: 40px";
document.body.replaceChildren(element);
const root = createRoot(element);
const MODES = ["Chat", "Plan"].map((name) => ({ id: name, name, placeholder: "" }));
const EFFORTS = ["Off", "Low"].map((name) => ({ id: name, name }));
/**
 * Two message boxes on one page, in place of Ace. The page's "plan" event gives both their chat's first plan, "stop" also takes
 * all agents but the first away, and "Chat" and "Plan" move both to that mode, as another window does. The page's `chosen` holds
 * the mode a person chose last, which moves neither. "effort" gives both a model's efforts, and one chosen in either moves both.
 */
const draw = (plan: boolean, mentions = AGENTS, props?: Partial<ComponentProps<typeof ChatComposer>>) => root.render(["First", "Second"].map((name) => (
	<section key={name} aria-label={name}>
		<ChatComposer scope={name} mentions={mentions} plan={plan} onSend={() => {}} {...props} />
	</section>
)));
const work = (effort: string) => draw(false, AGENTS, {
	mode: "ace", models: [{ id: "coder", name: "coder", vendor: "" }], onModelChange: () => {}, efforts: EFFORTS, effort, onEffortChange: work,
});
addEventListener("effort", () => work("Off"));
addEventListener("plan", () => draw(true));
addEventListener("stop", () => draw(true, AGENTS.slice(0, 1)));
for (const { id } of MODES) addEventListener(id, () => draw(false, AGENTS, { modes: MODES, mode: id, onModeChange: (chosen) => Object.assign(window, { chosen }) }));
draw(false);

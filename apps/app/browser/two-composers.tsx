import { createRoot } from "react-dom/client";

// The box alone, as the whole library is slow to bundle.
import { ChatComposer } from "../../../packages/ui/src/components/composer/chat-composer";

const AGENTS = ["reviewer-api", "reviewer-ui", "implementer-packages-ui-src-components-rich-text-text-editor-ts"].map((name, chat) => ({ id: `${chat}`, name, agent: { chat, name, state: "running" as const } }));

const element = document.createElement("main");
element.style.cssText = "position: fixed; inset: 0; display: flex; flex-direction: column; justify-content: space-around; padding: 40px";
document.body.replaceChildren(element);
const root = createRoot(element);
/** Two message boxes on one page, in place of Ace. The page's "plan" event gives both their chat's first plan, and "stop" also takes all agents but the first away. */
const draw = (plan: boolean, mentions = AGENTS) => root.render(["First", "Second"].map((name) => (
	<section key={name} aria-label={name}>
		<ChatComposer scope={name} mentions={mentions} plan={plan} onSend={() => {}} />
	</section>
)));
addEventListener("plan", () => draw(true));
addEventListener("stop", () => draw(true, AGENTS.slice(0, 1)));
draw(false);

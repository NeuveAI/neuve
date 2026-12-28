import { createRoot } from "react-dom/client";

// The box alone, as the whole library is slow to bundle.
import { ChatComposer } from "../../../packages/ui/src/components/composer/chat-composer";

/** Two message boxes on one page, in place of Ace. */
const root = document.createElement("main");
root.style.cssText = "position: fixed; inset: 0; display: flex; flex-direction: column; justify-content: space-around; padding: 40px";
document.body.replaceChildren(root);
createRoot(root).render(["First", "Second"].map((name) => (
	<section key={name} aria-label={name}>
		<ChatComposer scope={name} onSend={() => {}} />
	</section>
)));

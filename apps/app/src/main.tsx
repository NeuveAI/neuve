import { createRoot } from "react-dom/client";

import "./styles.css";
import "./viewport";

import { deployed, gateway } from "./address";
import { Connect } from "./connect";
import { clearSession, enter } from "./hosted";
import { SignIn, Unreachable } from "./sign-in";

const RETRY = 1000;
const root = createRoot(document.getElementById("root")!);
// The app module opens the gateway connection, so load it only when there is one to open.
const load = () => void import("./app").then(({ App }) => root.render(<App />));

async function start() {
	let entered: boolean;
	try {
		entered = await enter();
	} catch {
		root.render(<Unreachable />);
		setTimeout(start, RETRY);
		return;
	}
	if (entered) return load();
	clearSession();
	root.render(<SignIn />);
}

if (!gateway) root.render(<Connect />);
// A hosted service is always HTTPS, so a host on loopback loads without asking.
else if (deployed || location.protocol !== "https:") load();
else void start();

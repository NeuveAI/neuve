import { connect } from "node:net";
import { neuveSocket } from "./isolate-wire";

const argv = process.argv.slice(2);
const stdin = argv[0] === "proof" && argv[1] === "record" && argv.includes("--stdin")
	? await Bun.stdin.text() : undefined;
const socket = connect(neuveSocket);
socket.write(JSON.stringify({ argv, cwd: process.cwd(), stdin }) + "\n");
try {
	socket.setEncoding("utf8");
	let reply = "";
	for await (const chunk of socket) reply += chunk;
	const { stdout, stderr, code } = JSON.parse(reply);
	await Promise.all([Bun.write(Bun.stdout, stdout), Bun.write(Bun.stderr, stderr)]);
	process.exitCode = code;
} catch {
	process.stderr.write("neuve: The host connection closed.\n");
	process.exitCode = 1;
}

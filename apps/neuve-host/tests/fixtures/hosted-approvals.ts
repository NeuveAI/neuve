import { mock } from "bun:test";
import { ok } from "@earendil-works/pi-durable/env";
import * as vm from "../../src/isolate";

// The scripted provider needs an empty guest to read its instructions, never a shell.
const isolates = vm.isolates;
mock.module("../../src/isolate", () => ({
	...vm,
	isolates(options: vm.IsolateOptions) {
		const guest = isolates(options);
		return {
			...guest,
			env(cwd: string, chat: number) {
				return {
					...guest.env(cwd, chat),
					async readTextFile() { return ok(""); },
					async listDir() { return ok([]); },
					async absolutePath() { return ok(cwd); },
				};
			},
		};
	},
}));

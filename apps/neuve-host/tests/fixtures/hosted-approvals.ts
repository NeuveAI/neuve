import { mock } from "bun:test";
import { ok } from "@earendil-works/pi-durable/env";
import { emptyRouting } from "@neuve/runtime/routing";
import * as store from "@neuve/runtime/routing-store";
import * as vm from "../../src/isolate";

// This worker has only the scripted provider. The gateway still uses its own live team policy.
mock.module("@neuve/runtime/routing-store", () => ({
	...store,
	hostedRouting() {
		const config = emptyRouting();
		config.policy.allowedModels = [{ provider: "faux", modelId: "coder" }];
		return config;
	},
}));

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

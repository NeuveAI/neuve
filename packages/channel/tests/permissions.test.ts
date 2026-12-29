import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { isRequestFor } from "@neuve/runtime/approval";
import { commandDecision } from "../src/permissions";
import { parseRequest } from "../src/parse";
import type { ChannelPermissions } from "../src/protocol";
import { Fixture, isolateClaudeConfig, MODEL, OWNER } from "./helpers";

isolateClaudeConfig();
const rules: ChannelPermissions = { mode: "default", allow: ["git *", "bun test *"], ask: ["git push *"], deny: ["git push origin main", "curl *"] };
const full: ChannelPermissions = { ...rules, mode: "full-access" };
const none: ChannelPermissions = { mode: "full-access", allow: [], ask: [], deny: [] };
const previous = { permissions: { mode: "default", allow: [], ask: [], deny: [] } as ChannelPermissions, shared: false, isolated: false };
const save = (permissions = full, author = OWNER) => ({ op: "permissions", author, permissions, previous } as const);
const inLane = (folder = "/work/lane", project = "/work/project") => ({ folder, lane: folder, project });

// Routine work must neither wait on a person nor grant a native request to leave the workspace.
test("empty lists use the shared defaults, even after adding an unrelated rule", () => {
	const workspace = inLane();
	for (const policy of [previous.permissions, { ...previous.permissions, allow: ["echo hello"], deny: ["touch denied"] }]) {
		for (const command of ["pwd", "ls -la", "git status --short", "git diff --stat", "bun test", "npm run build",
			"touch src/file", "echo ok > result", "git add src && git commit -m work", "git clean -nd", "git clean --dry-run",
			"git log --oneline", "echo 'sudo rm -rf /'", "git status >/dev/null", "git switch main", "git switch -c topic",
			"git checkout -b topic", "git reset --soft HEAD~1", "git worktree list", "git rm --cached old",
			"gh pr view", "gh release list", "gh api repos/owner/project --jq .name"])
			expect(commandDecision(command, policy, false, workspace), command).toBe("default");
		for (const command of ["sudo make install", "env TEST=1 sudo -n true", "git -C . reset --hard HEAD~1", "git clean -fd",
			"git restore file", "git checkout -- file", "git checkout -f", "git checkout .", "git checkout :/", "git checkout README.md",
			"git switch -C topic", "git reset --merge", "git reset --keep", "git stash drop", "git branch -D old", "git branch -df old",
			"git clean -eindex -f", "git push origin main", "git worktree remove --force ../old", "git -C . rm -rf old", "git rm --force old",
			"npm publish", "npm --tag next publish", "gh repo delete owner/project", "gh release delete old", "gh release upload draft file",
			"gh api -X DELETE repos/owner/project", "gh api repos/owner/project/issues --field title=test", "rsync src/ ../copy", "nc example.test 80",
			"gh pr merge", "curl https://example.test", "true && rm -r dist", "bash -lc 'git clean -f'", "echo $(git reset --hard)",
			"touch ../outside", "cp src /etc/example", "printf ok > ../out", "tee ~/outside", "mkdir -p /opt/tool",
			'echo ok > "$OUT"', 'rm "$FILE"', "cd ../other && touch file", "cd && touch file", "git clean -f -- -n", "rm /dev/null"])
			expect(commandDecision(command, policy, false, workspace), command).toBe("ask");
	}
});

test("an owner can narrow or authorize a default question without lifting a hard block", () => {
	const policy = { ...previous.permissions, allow: ["rm -r cache", "git push *", "git status"] };
	expect(commandDecision("rm -r cache", policy, false)).toBe("allow");
	expect(commandDecision("git status && rm -r cache", policy, false)).toBe("allow");
	expect(commandDecision("git status && rm -r other", policy, false)).toBe("ask");
	expect(commandDecision("rm -r cache", { ...policy, ask: ["rm *"] }, false)).toBe("ask");
	expect(commandDecision("rm -r cache", { ...policy, deny: ["rm *"] }, false)).toHaveProperty("deny");
	expect(commandDecision("git push --force origin main", policy, false)).toHaveProperty("deny");
	expect(commandDecision("sudo true", none, false)).toBe("allow");
	expect(commandDecision("git reset --hard", none, false)).toBe("allow");
	expect(commandDecision("sudo rm -r ~+", none, false)).toHaveProperty("deny");
});

// An approved plan's host implementer is already instructed to push its own work lane.
test("only the plan's ordinary lane push keeps the runtime defaults", () => {
	const workspace = { ...inLane(), planBranch: "neuve/work" };
	const command = "git push -u origin neuve/work";
	expect(commandDecision(command, previous.permissions, false, workspace)).toBe("default");
	expect(commandDecision(command, previous.permissions, false)).toBe("ask");
	for (const other of ["git push -u origin main", "git push -u other neuve/work", "git push -u origin neuve/work main",
		"git -C ../other push -u origin neuve/work", "cd ../other && " + command])
		expect(commandDecision(other, previous.permissions, false, workspace), other).toBe("ask");
	expect(commandDecision(command, { ...previous.permissions, ask: ["git push *"] }, false, workspace)).toBe("ask");
	expect(commandDecision(command, { ...previous.permissions, deny: ["git push *"] }, false, workspace)).toHaveProperty("deny");
});

test("only complete, understood commands receive an automatic grant", () => {
	for (const command of ["git status", "bun test", "git status && bun test a.ts", "/bin/zsh -lc 'git status'"])
		expect(commandDecision(command, rules, false)).toBe("allow");
	for (const command of ["git status && bash -lc 'echo extra'", "gitx status", "bun testing", "git status && echo extra", "git status > file", "git show $target", "git show $(echo HEAD)"])
		expect(commandDecision(command, rules, false)).toBe("default");
	for (const command of ["git push", "git status | git push origin feature", "TEST=x git -C repo push origin feature"])
		expect(commandDecision(command, full, false)).toBe("ask");
	for (const command of ["git push origin main", "bun test && (FOO=x curl example.org)", "echo $(curl example.org)", "env X=1 /usr/bin/curl -I example.org", "bash -lc 'curl example.org'", "bash --noprofile -c 'curl example.org'", "curl '"])
		expect(commandDecision(command, full, false)).toHaveProperty("deny");
	expect(commandDecision("echo 'curl example.org'", full, false)).toBe("allow");
});

// An unknown option can consume the word the checker would otherwise treat as the program.
test("wrappers ask about unknown options and check the command after env's search path", () => {
	for (const wrapper of ["command", "builtin", "noglob", "exec", "nohup", "env", "sudo", "timeout", "time", "nice", "stdbuf", "xargs"]) {
		for (const option of ["--made-up-option", "-Q"]) {
			const source = wrapper + " " + option + " value git status";
			expect(commandDecision(source, none, false), source).toBe("ask");
		}
	}
	for (const command of ["git push --force origin main", "curl example.org", "rm -rf ~"]) {
		const source = "env -P /usr/bin " + command;
		expect(commandDecision(source, { ...none, deny: ["curl *"] }, false), source).toHaveProperty("deny");
	}
});

test("wrapping a command preserves built-in blocks, Deny and Ask in Full access", () => {
	for (const prefix of ["timeout 60", "timeout -k 2 -s TERM 30s", "gtimeout --signal=TERM -- 5", "nice -n 2",
		"time", "time -p", "/usr/bin/time -p", "stdbuf -o L -e0", "xargs", "xargs -0 -P 2 -n 1", "env TEST=x timeout 10 nice",
		"env -P /usr/bin", "env -i", "env --ignore-environment", "env -iP/usr/bin", "timeout --preserve-status 5",
		"nice -5", "nice -n5", "sudo -E", "sudo --preserve-env=PATH", "xargs -t", "xargs -tn5", "stdbuf -oL", "exec -c"]) {
		for (const command of ["git push --force", "git push origin main", "rm -rf ~"])
			expect(commandDecision(prefix + " " + command, full, false)).toHaveProperty("deny");
		expect(commandDecision(prefix + " git push origin feature", full, false)).toBe("ask");
		expect(commandDecision(prefix + " git status", full, false)).toBe("allow");
	}
	for (const command of ["eval 'git push -f'", "eval 'git push' 'origin main'", "timeout 1 sh -c 'git push origin main'", "builtin eval 'echo ok; curl example.org'"])
		expect(commandDecision(command, full, false)).toHaveProperty("deny");
	expect(commandDecision("eval 'git push origin feature'", full, false)).toBe("ask");
	expect(commandDecision("timeout 2 sudo git status", { ...full, deny: ["sudo *"] }, false)).toHaveProperty("deny");
	expect(commandDecision("command -v curl", full, false)).toBe("allow");
	expect(commandDecision("echo timeout 2 git push -f", full, false)).toBe("allow");
	for (const command of ["timeout 3 echo unknown", "eval 'echo unknown'", "env xargs echo unknown"])
		expect(commandDecision(command, { ...rules, allow: ["timeout *", "eval *", "env *"] }, false)).toBe("default");
});

test("destructive defaults hold in Full access and coordinator status only changes forced pushes", () => {
	for (const option of ["--force", "-f", "-uf", "--force-with-lease", "--force-with-lease=main:x", "--force-if-includes", "+HEAD:feature"]) {
		const command = "git -C repo push origin " + option;
		expect(commandDecision(command, full, false)).toHaveProperty("deny");
		expect(commandDecision(command, full, true)).toBe("ask");
	}
	for (const command of ["git push --mirror", "git push -d topic", "git push --delete origin topic", "git push origin :topic", "git push --prune",
		"rm -rf /", "rm -rf *", "rm -rf /home/user", "rm -rf .git", "rm -r -f ~", 'rm -fr "$HOME"', "sudo rm --recursive /Users/*", "dd of=/dev/disk0", "diskutil eraseDisk disk0"]) {
		expect(commandDecision(command, full, true)).toHaveProperty("deny");
	}
	expect(commandDecision("rm -rf build", full, false)).toBe("allow");
});

test("the channel also checks the push options supplied by Git configuration", () => {
	for (const command of ["git -c remote.origin.push=+HEAD:main push origin", "git -cremote.origin.push=+HEAD:main push origin"]) {
		expect(commandDecision(command, full, false)).toHaveProperty("deny");
		expect(commandDecision(command, full, true)).toBe("ask");
	}
	for (const command of ["git -c remote.origin.mirror=true push", "git -c remote.origin.push=:main push origin", "git -c remote.origin.push=main push origin"])
		expect(commandDecision(command, full, true)).toHaveProperty("deny");
	expect(commandDecision("git -c color.ui=false push origin feature", full, false)).toBe("ask");
	for (const command of ["F=-f; git push $F", 'git -c remote.origin.push="$branch" -C "$PWD" push', "git --config-env=remote.origin.push=PUSH push origin"])
		expect(commandDecision(command, full, false)).toBe("ask");
	expect(commandDecision('git -C "$PWD" push origin feature', full, false)).toBe("ask");
});

const guide: ChannelPermissions = { ...rules, allow: ["git status *", "bun test *"], deny: ["git push origin main"] };
const policies: ChannelPermissions[] = [
	none, { ...guide, mode: "full-access" }, guide, { ...guide, allow: ["git *"], ask: [] }, previous.permissions,
];
const blocked = policies.map(() => "deny" as const);
const asked = policies.map(() => "ask" as const);

function decisions(source: string, coordinator = false) {
	return policies.map(policy => {
		const decision = commandDecision(source, policy, coordinator, inLane());
		return typeof decision === "string" ? decision : "deny";
	});
}

test("unreadable commands need a person even with Full access or a wildcard Allow", () => {
	for (const source of [
		'"$EDITOR" f', '"$BUN" test', "$(which bun) test", 'eval "$(ssh-agent -s)"', 'eval "$(fnm env)"',
		'bash -c "cd $DIR && bun test"', "for f in a b; do $CMD $f; done", 'eval "touch $(echo first)"',
		"bash -c 'echo \"'", "eval 'echo \"'", "env ".repeat(9) + "git status",
	]) {
		expect(decisions(source), source).toEqual(asked);
		expect(commandDecision(source, { ...previous.permissions, allow: ["*"] }, false, inLane()), source).toBe("ask");
	}
});

test("a readable block wins regardless of where the unreadable command appears", () => {
	for (const source of [
		"$TOOL x; git push --force origin main", "git push --force origin main; $TOOL x",
		"$TOOL x && rm -rf ~", "rm -rf ~ && $TOOL x", 'eval "$(fnm env)"; git push --force origin main',
		"bash -c 'git push --force origin main; $X'", "git push --force origin main; bash -c 'echo \"'",
		"eval 'echo \"'; git push --delete origin topic", "dd of=/dev/disk0; $TOOL x",
		"git push --force origin main; env -S 'echo ok'", "git push --force origin main; git --unknown status",
		"cd build && rm -r ../keep; GIT_CONFIG_GLOBAL=/tmp/g git status",
	]) expect(decisions(source), source).toEqual(blocked);
	for (const source of ["$TOOL x; git push origin main", "git push origin main; $TOOL x"])
		expect(decisions(source), source).toEqual(["ask", "deny", "deny", "deny", "ask"]);
});

test("the shell nesting limit and a top-level parse error still block the command", () => {
	for (const source of ["eval ".repeat(9) + "true", 'echo "'])
		expect(decisions(source), source).toEqual(blocked);
});

test("Deny still matches unreadable commands and their unwrapped forms", () => {
	const policy = { ...none, deny: ["$TOOL *", "env -S *", "git --unknown *", "bash -c *"] };
	for (const source of ["$TOOL x", "timeout 5 $TOOL x", "env -S 'echo hi'", "sudo git --unknown status", 'bash -c "$script"'])
		expect(commandDecision(source, policy, false), source).toMatchObject({ deny: expect.stringContaining("channel permission") });
});

test("Git options, configuration and shell wrappers preserve the decision across permission modes", () => {
	const config = "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=+HEAD:refs/heads/main";
	for (const source of [
		"git --super-prefix path push --force origin main", "git --shallow-file file push --force origin main",
		"git --made-up-option value push origin main",
		"git --config-env remote.origin.push=X push origin", "git -c alias.p='push --force' p origin main",
		"git --config-env=alias.p=ENV p origin main", "git --config-env alias.p=ENV p origin main",
		"git -c url.other.pushInsteadOf=origin push origin", "git -c branch.main.pushRemote=other push",
		"git -c include.path=other push", 'git -c "$config" push origin',
		config + " git push origin", "env " + config + " git push origin", "export " + config + " && git push origin",
		"GIT_CONFIG_PARAMETERS=\"'remote.origin.push=+HEAD:main'\" git push",
		"env -S 'git push --force origin main'", "env --split-string='git push --force origin main'",
		"bash -c --", "bash -c -o pipefail", 'bash -c -- "$script"', "env GIT_CONFIG_GLOBAL=/tmp/g git push origin feature",
	]) expect(decisions(source), source).toEqual(asked);
	expect(decisions("GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.push GIT_CONFIG_VALUE_0=+refs/heads/main git push origin main"))
		.toEqual(["ask", "deny", "deny", "deny", "ask"]);
	for (const source of [
		"git push --force origin x", "git --attr-source HEAD push --force origin main", "git --list-cmds builtins push --force origin main",
		"git -c remote.origin.mirror=2 push", "env -P /usr/bin git push --force origin main", "bash -c -- 'git push --force origin main'",
		"bash -c -- 'rm -rf ~'", "sh -c -- 'git push --force origin main'", "zsh -c -- 'git push --force origin main'",
		"sh -c -e 'git push --force origin main'",
		"git push --force-with-l origin main", "git push --force-with-l=main:x origin main", "git push --forc origin main",
		"git push --force-if origin main", "git push -uf origin main", "git push origin +HEAD:main",
	]) expect(decisions(source), source).toEqual(blocked);
	for (const source of ["git push --delet origin other", "git push --del origin other", "git push --mirr origin",
		"git push --prun origin", "git push -fd origin other"]) {
		expect(decisions(source), source).toEqual(blocked);
		expect(decisions(source, true), source).toEqual(blocked);
	}
	for (const prefix of ["bash -c --", "bash -o pipefail -c", "bash -c -o pipefail", "bash -c +o pipefail", "bash -c -O extglob"]) {
		expect(decisions(prefix + " 'curl example.org'"), prefix).toEqual(decisions("bash -c 'curl example.org'"));
		expect(commandDecision(prefix + " 'curl example.org'", full, false), prefix).toHaveProperty("deny");
		expect(commandDecision(prefix + " 'git push origin feature'", guide, false), prefix).toBe("ask");
	}
	for (const prefix of ["git --attr-source HEAD", "git --attr-source=HEAD", "git -c color.ui=false"]) {
		for (const branch of ["main", "feature"])
			expect(decisions(prefix + " push origin " + branch), prefix).toEqual(decisions("git push origin " + branch));
	}
	expect(decisions("git push --force origin x", true)).toEqual(["allow", "ask", "ask", "allow", "ask"]);
	const restricted = { ...none, ask: ["git push --force *"], deny: ["git push --force-with-lease=*"] };
	expect(commandDecision("git push --forc origin x", restricted, true)).toBe("ask");
	expect(commandDecision("git push --force-with-l=main:x origin x", restricted, true)).toHaveProperty("deny");
});

// A standalone bang is a regular argument after the command name. Only a leading bang negates the pipeline.
test("a literal ! stays with the command for grants and refusals", () => {
	const command = "test ! -e marker";
	const policy: ChannelPermissions = { ...none, mode: "ask", allow: [command, "test -e marker", "touch after"] };
	for (const source of [command, "test '!' -e marker"]) {
		expect(commandDecision(source + " && touch after", policy, false)).toBe("allow");
		expect(commandDecision(source, { ...none, ask: [command] }, false)).toBe("ask");
		expect(commandDecision(source, { ...none, deny: [command] }, false)).toHaveProperty("deny");
	}
	expect(commandDecision("! test -e marker", policy, false)).toBe("allow");
	expect(commandDecision("! test -e marker", { ...none, deny: ["test -e marker"] }, false)).toHaveProperty("deny");
	expect(commandDecision("rm -r ! .git", none, false)).toHaveProperty("deny");
});

// The parser sees the entire script. Quoted text, nested arguments and errors must keep their own rules.
test("literal bangs preserve quoted rules and nested command checks", () => {
	const quoted = 'echo "λ😀 ! b"';
	const policy: ChannelPermissions = { ...none, mode: "ask", allow: ["echo !", "echo ! !", quoted], deny: ["test ! -e marker"] };
	for (const source of ["echo ! ! | " + quoted, quoted + " && echo !; (echo !)", "(echo ! )"])
		expect(commandDecision(source, policy, false), source).toBe("allow");
	for (const source of ["if ! test ! -e marker; then echo done; fi", "echo $(test ! -e marker)",
		"echo $(test ! -e marker && echo ! )", 'echo "${foo:-$(test ! -e marker)}"', "bash -c 'test ! -e marker'"])
		expect(commandDecision(source, policy, false), source).toHaveProperty("deny");
	for (const source of ["echo $(echo !)", "cat <(echo !)", "cat >(echo !)", "echo `echo !`"])
		expect(commandDecision(source, { ...previous.permissions, ask: ["echo !"] }, false), source).toBe("ask");
	expect(commandDecision("echo foo\\ !", { ...none, ask: ["echo foo !"] }, false)).toBe("ask");
	for (const source of ["echo ! &&", "echo \0"])
		expect(commandDecision(source, none, false), source).toHaveProperty("deny");
});

// A leading negation determines how Bash reads a following conditional or timed command.
test("pipeline negation preserves test operators and literal arguments", () => {
	const policy: ChannelPermissions = { ...none, mode: "ask", allow: ["echo ok"] };
	for (const source of ["if ! [[ ! -e marker ]]; then echo ok; fi", "echo ok; ! [[ ! -e marker ]]"])
		expect(commandDecision(source, policy, false), source).toBe("allow");
	for (const nested of ["echo $(if [[ ! -e file ]]; then test ! -e marker; fi)",
		'echo $(if [[ "$a" != "$b" ]]; then test ! -e marker; fi)'])
		expect(commandDecision(nested, { ...none, ask: ["test ! -e marker"] }, false), nested).toBe("ask");
	const timed = "if ! time ! test ! -e marker; then echo ok; fi";
	expect(commandDecision(timed, { ...none, ask: ["test ! -e marker"] }, false)).toBe("ask");
	for (const heredoc of ["cat <<'!'\n!\n", "cat <<-'!'\n\t!\n", "cat <<'A ! B'\nA ! B\n",
		"cat <<'A !'\nA !\n", 'cat <<"! A"\n! A\n']) {
		for (const command of ["echo !", "test ! -e marker"]) {
			for (const source of [heredoc + command, "(" + command + "; " + heredoc + ")", "(" + heredoc + command + ")"])
				expect(commandDecision(source, { ...none, ask: [command] }, false), source).toBe("ask");
		}
	}
});

// Expanding heredocs normalize tabs and continuations before parsing command substitutions.
test("heredoc substitutions still ask for their command after whitespace normalization", () => {
	for (const command of ["echo !", "test ! -e marker"]) {
		const policy = { ...previous.permissions, ask: [command] };
		for (const prefix of ["cat <<-EOF\n\t", "cat <<EOF\nbefore\\\n"])
			expect(commandDecision(prefix + "$(" + command + ")\nEOF", policy, false)).toBe("ask");
		expect(commandDecision("cat <<'EOF'\n$(" + command + ")\nEOF", policy, false)).toBe("default");
	}
});

test("a pasted command keeps its quotes, and a grant still covers only that command", () => {
	const quoted = { ...rules, allow: ['echo "a b"'], ask: ['echo "check first"'], deny: ['echo "never"'] };
	expect(commandDecision('echo "a b"', quoted, false)).toBe("allow");
	expect(commandDecision('echo "a b" && echo more', quoted, false)).toBe("default");
	expect(commandDecision('echo "a b" && echo "check first"', quoted, false)).toBe("ask");
	expect(commandDecision('echo "a b" && echo "never"', quoted, false)).toHaveProperty("deny");
});

test("an exact Allow keeps word boundaries, while Ask, Deny and wildcards still see every form", () => {
	const split = { ...rules, allow: ["echo red blue", "echo red", "printf *"] };
	for (const command of ['echo "red blue"', "echo 'red blue'", "echo red\\ blue", 'echo red ""', 'echo "" red', "echo '\"red' 'blue\"'"])
		expect(commandDecision(command, split, false)).toBe("default");
	for (const command of ["echo red blue", 'echo "red" blue', "echo 'red'", 'printf "red blue"', "printf red\\ blue"])
		expect(commandDecision(command, split, false)).toBe("allow");
	const quoted = { ...rules, allow: ['echo "red blue"', "echo red\\ blue"] };
	for (const command of ['echo "red blue"', "echo red\\ blue"]) expect(commandDecision(command, quoted, false)).toBe("allow");
	for (const command of ["echo red blue", "echo '\"red' 'blue\"'"]) expect(commandDecision(command, quoted, false)).toBe("default");
	for (const command of ['echo "red blue"', "echo 'red blue'"]) {
		expect(commandDecision(command, { ...split, ask: ["echo red blue"] }, false)).toBe("ask");
		expect(commandDecision(command, { ...split, deny: ["echo red blue"] }, false)).toHaveProperty("deny");
	}
});

test("a program or Git subcommand the shell computes needs a person", () => {
	for (const command of ["$TOOL status", "${TOOL} status", "$(echo git) status", "`echo git` status", "/usr/bin/$TOOL status", '/usr/bin/"$TOOL" status',
		"$DIR/git status", "/usr/bin/gi? status", "/usr/bin/{git,echo} status", "timeout 5 $TOOL status", "env TEST=x $TOOL status", "$DIR/timeout 5 git status",
		"eval '$TOOL status'", 'eval "$(cat script)"', "bash -c '$TOOL status'",
		"git $SUB origin feature", 'git "$SUB" origin feature', "git -C repo $SUB origin feature", "git $(echo push) origin feature", "git pu?h origin feature"]) {
		expect(commandDecision(command, full, false), command).toBe("ask");
		expect(commandDecision(command, rules, false), command).toBe("ask");
	}
	for (const command of ['"$HOME/.bun/bin/bun" test a.ts', '"$(git rev-parse --show-toplevel)"/bin/tool --check', "./scripts/check.sh $TARGET",
		'git -C "$PWD" status', "git show $target", 'echo "$TOOL" *.ts', "command -v $TOOL", "[ -f x ]", "timeout 5 git status"])
		expect(commandDecision(command, full, false)).toBe("allow");
	expect(commandDecision("git show $target", rules, false)).toBe("default");
	expect(commandDecision('"$HOME/bin/git" push --force', full, false)).toHaveProperty("deny");
	expect(commandDecision('"$HOME/bin/git" push origin feature', full, false)).toBe("ask");
	expect(commandDecision('git -C "$PWD" push origin feature', full, false)).toBe("ask");
});

test("a command cannot remove the work lane or the project by naming their paths", () => {
	const workspace = inLane("/work/lanes/my lane", "/work/checkout");
	for (const target of ['"/work/lanes/my lane"', '"$PWD"', "/work/checkout/*", "../../checkout", "/work"])
		expect(commandDecision("rm -rf " + target, full, false, workspace)).toHaveProperty("deny");
	expect(commandDecision("rm -rf /work/checkout/build", full, false, workspace)).toBe("allow");
});

// A runtime can choose a working directory independently for each command.
test("a command in a sibling folder still protects the assigned work lane", () => {
	const workspace = { folder: "/work/other", lane: "/work/lanes/chat", project: "/work/project" };
	for (const policy of [none, { ...previous.permissions, allow: ["rm *"] }]) {
		for (const target of ["../lanes/chat", "/work/lanes", "../lanes/chat/*", "../project", "/work/other"])
			expect(commandDecision("rm -r " + target, policy, false, workspace), target).toHaveProperty("deny");
		expect(commandDecision("rm -r ../lanes/chat/build", policy, false, workspace)).toBe("allow");
	}
	for (const source of ["touch file", "echo hello > file"])
		expect(commandDecision(source, previous.permissions, false, workspace), source).toBe("ask");
	expect(commandDecision("pwd", previous.permissions, false, workspace)).toBe("default");
});

// The shell may resolve a relative target from a different folder than the one the channel knows.
test("recursive cleanup after a directory change needs an absolute target", () => {
	const workspace = inLane();
	for (const source of ["cd .. && rm -r lane", "pushd .. && rm -r lane", "popd && rm -r lane",
		"env -C .. rm -r lane", "env -iC.. rm -r lane", "env --chdir=.. rm -r lane", "sudo -D .. rm -r lane",
		"cd .. && sh -c 'rm -r lane'", "bash -c 'cd .. && rm -r lane'", "cd .. && rm -r -- -cache"]) {
		for (const mode of ["default", "ask", "full-access"] as const)
			expect(commandDecision(source, { ...none, mode, allow: ["*"] }, false, workspace), source).toHaveProperty("deny");
	}
	for (const source of ["cd build && rm -r /work/lane/build/cache", "rm -r build/cache", "cd build && git status", "echo cd && rm -r build"])
		expect(commandDecision(source, none, false, workspace), source).toBe("allow");
});

// A relative removal can reach a protected folder outside the work lane even in Full access.
test("recursive removal checks the resolved target with or without a trailing slash", () => {
	for (const base of ["/w", join(homedir(), "w")]) {
		const workspace = inLane(join(base, "lane"), join(base, "project"));
		const protectedPaths = ["/", homedir(), "/Users", "/home", "/Users/other", "/home/other", "/usr", "/root", "/private", "/private/etc", "/private/var"];
		const climbs = ["../..", "./../..", "a/../../..", "../../..", "../../../..", "../../../../..",
			...protectedPaths.map(path => relative(workspace.folder, path))];
		for (const suffix of ["", "/"]) {
			for (const target of [...climbs, "../project/.git", "~", "$HOME", "$PWD", "*"])
				expect(commandDecision("rm -rf " + target + suffix, none, false, workspace), target + suffix).toHaveProperty("deny");
			for (const target of ["build", "../project/build"])
				expect(commandDecision("rm -rf " + target + suffix, none, false, workspace), target + suffix).toBe("allow");
		}
	}
});

// Case aliases, home expansion and abbreviated options can name the same recursive removal.
test("recursive removal protects case variants and paths relative to home", () => {
	const workspace = inLane("/w/lane", "/w/project");
	const otherHome = relative(homedir(), "/home/other");
	for (const target of ["/users/x", "/USERS/X", "/library", "/W/LANE", "../PROJECT", "/W", "build/.GIT",
		`~/${otherHome}`, `$HOME/${otherHome}`, `"$HOME"/${otherHome}`, `\${HOME}/${otherHome}`, `"\${HOME}/${otherHome}"`, "~", "$HOME", "$PWD"])
		expect(commandDecision("rm -rf " + target, none, false, workspace), target).toHaveProperty("deny");
	for (const option of ["--recursiv", "--rec", "--r"])
		expect(commandDecision("rm " + option + " --force /", none, false, workspace), option).toHaveProperty("deny");
	for (const target of ["build", "../project/build", "~/scratch/build"])
		expect(commandDecision("rm -rf " + target, none, false, workspace), target).toBe("allow");
});

// An empty expansion can turn a cleanup into a recursive removal of the root or the checkout.
test("recursive removal requires a target the channel can check before expansion", () => {
	for (const command of ['rm -rf "$BUILD_DIR/"', 'rm -rf "$(echo /)"', "rm -r build $TARGET", 'sudo rm -R -- "${DIR}/"*',
		'time rm --recursive "$HOME/$DIR"', 'rm -rf "${HOME:+/}"', 'rm -rf "${HOME}cache"', "sh -c 'rm -rf \"$DIR/\"'"]) {
		for (const mode of ["default", "ask", "full-access"] as const)
			expect(commandDecision(command, { ...none, mode, allow: ["*"] }, false), command).toHaveProperty("deny");
	}
	for (const command of ["rm -rf build/*", "rm -rf ~/scratch/build", 'rm -rf "$HOME/scratch/build"', 'rm -rf "${HOME}"/scratch/build',
		"rm -rf '$DIR/'", 'rm -f "$FILE"', 'env NAME="$NAME" rm -r build'])
		expect(commandDecision(command, none, false), command).toBe("allow");
});

test("recursive cleanup checks the folder before the first shell pattern", () => {
	const workspace = inLane();
	for (const target of ["~/.*", '"$HOME"/.??*', "/Volume?", "/{Users,tmp}", '/{Users,"tmp"}', "/[Uu]sers", "../proj*", "../project/.*",
		"build/../?*", "build/{..,cache}", "build/*/../..", "build/*/.git", ".g?t", "*/cache",
		"build/.?/cache", "build/.[.]/cache", "build/*/.*/*", "build/.g?t", "build/{.git,tmp}"]) {
		for (const mode of ["default", "ask", "full-access"] as const)
			expect(commandDecision("rm -rf " + target, { ...none, mode, allow: ["*"] }, false, workspace), target).toHaveProperty("deny");
	}
	for (const target of ["build/*", "build/*.js", "build/chunk-?", '"build"/*', "'literal[abc]'", "~/scratch/build/*",
		"build/.cache/*", "build/*/.cache", "'build/.g?t'"]) {
		expect(commandDecision("rm -r " + target, none, false, workspace), target).toBe("allow");
		expect(commandDecision("rm -r " + target, previous.permissions, false, workspace), target).toBe("ask");
	}
	expect(commandDecision("rm -r build/*", { ...rules, allow: ["rm -r build/*"] }, false, workspace)).toBe("allow");
});

test("only a verified owner saves permissions, and metadata agrees after reopening", async () => {
	const fixture = await Fixture.create();
	try {
		const watch = await fixture.watch();
		expect(await watch.until("metadata")).toMatchObject({ permissions: { mode: "default" }, isolated: false });
		await expect(fixture.channel.handle(parseRequest(save(), "guest"), () => {})).rejects.toThrow("Only the owner");
		await expect(fixture.request(save(full, "agent@other"))).rejects.toThrow("Only the owner");
		for (const deny of [[""], ["a\nb"], ["x".repeat(513)], Array(101).fill("a")])
			expect(() => parseRequest(save({ ...full, deny }), OWNER)).toThrow();
		await fixture.request(save());
		expect(await watch.until("metadata", event => event.permissions?.mode === "full-access")).toMatchObject({ permissions: full });
		await watch.stop();
		await fixture.restart();
		expect((await fixture.channel.info()).permissions).toEqual(full);
		await expect(fixture.request(save(rules))).rejects.toThrow("access changed");
		const share = { op: "share", author: OWNER, shared: true } as const;
		await expect(fixture.request(share)).rejects.toThrow("Full access is on");
		const confirmed = { ...previous, permissions: full };
		await expect(fixture.request({ ...share, previous: { ...confirmed, isolated: true } })).rejects.toThrow("access changed");
		await expect(fixture.request({ ...share, previous: { ...confirmed, permissions: { ...full, deny: [] } } })).rejects.toThrow("access changed");
		expect((await fixture.channel.info()).shared).toBe(false);
		await fixture.request({ ...share, previous: confirmed });
		await expect(fixture.request({ ...save(rules), previous: { ...previous, permissions: full } })).rejects.toThrow("access changed");
		await fixture.request({ ...save(rules), previous: { ...previous, permissions: full, shared: true } });
		expect((await fixture.channel.info()).permissions).toEqual(rules);
	} finally { await fixture.dispose(); }
});

const shell = (command: string, id: string) => fauxAssistantMessage(fauxToolCall("bash", { command }, { id }), { stopReason: "toolUse" });

test("one permission request controls exactly one real shell call, even with Full access", async () => {
	const fixture = await Fixture.create();
	try {
		await fixture.request(save({ ...full, allow: ["*"], deny: ["touch denied"], ask: ["touch *"] }));
		const watch = await fixture.watch({ op: "watch", approvals: true });
		fixture.script(shell("touch denied", "deny"), shell("touch first", "first"), shell("touch second", "second"), fauxAssistantMessage("Done."));
		const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, model: MODEL, text: "Work", attended: true });
		for (const [call, decision] of [["first", "allow"], ["second", "deny"]] as const) {
			const pending = await watch.until("approval-requests", event => event.requests.some(r => r.callId === call && r.state.kind === "open"));
			const request = pending.requests.find(r => r.callId === call)!;
			expect(request.asked).toMatchObject({ kind: "command", command: "touch " + call });
			// This shell's step has the request's own id, with nothing in front.
			expect(pending.requests.filter(r => isRequestFor(r, call))).toEqual([request]);
			expect(existsSync(join(fixture.lane.path, call))).toBe(false);
			await expect(fixture.request(save(rules))).rejects.toThrow("active work");
			await fixture.request({ op: "approval-answer", requestId: request.requestId, author: OWNER, decision });
		}
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(await watch.until("result", event => event.call === "deny")).toMatchObject({ error: true, unrun: true });
		expect(existsSync(join(fixture.lane.path, "first"))).toBe(true);
		for (const path of ["denied", "second"]) expect(existsSync(join(fixture.lane.path, path))).toBe(false);
		expect(watch.of("approval-requests").at(-1)?.requests).toHaveLength(2);
		expect(fixture.log.filter(row => row.event === "command.permission").map(row => row.fields?.decision)).toEqual(["deny", "ask", "ask"]);
		await watch.stop();
	} finally { await fixture.dispose(); }
}, 30000);

test("each unreadable shell call waits for its own answer in Full access without rules", async () => {
	const fixture = await Fixture.create();
	try {
		await fixture.request(save(none));
		const watch = await fixture.watch({ op: "watch", approvals: true });
		const command = '"$(command -v touch)" first';
		fixture.script(shell(command, "first"), shell(command, "again"), fauxAssistantMessage("Done."));
		const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, model: MODEL, text: "Work", attended: true });
		for (const [call, decision] of [["first", "deny"], ["again", "allow"]] as const) {
			const { requests } = await watch.until("approval-requests", event => event.requests.some(r => r.callId === call && r.state.kind === "open"));
			const request = requests.find(r => r.callId === call)!;
			expect(request.asked).toMatchObject({ kind: "command", command });
			expect(existsSync(join(fixture.lane.path, "first"))).toBe(false);
			await fixture.request({ op: "approval-answer", requestId: request.requestId, author: OWNER, decision });
		}
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(existsSync(join(fixture.lane.path, "first"))).toBe(true);
		expect(watch.of("approval-requests").at(-1)?.requests.map(r => r.state.decision)).toEqual(["deny", "allow"]);
		await watch.stop();
	} finally { await fixture.dispose(); }
}, 30000);

const skipped = "This command needs a person’s permission. Continue without it or ask the owner to run it in an attended chat.";
const rewrite = "Ace could not read this command, so write the program name and arguments literally or run the inner command directly.";
test.each([
	["touch ./blocked", { ...rules, mode: "ask", ask: [], allow: ["touch allowed"] }, skipped],
	["touch blocked", { ...none, ask: ["touch blocked"] }, skipped],
	['"$(command -v touch)" blocked', none, skipped + " " + rewrite],
	["$TOOL x", { ...none, ask: ["$TOOL *"] }, skipped],
	["$TOOL x; touch blocked", { ...none, ask: ["touch blocked"] }, skipped],
	["$TOOL x; touch ../outside", { ...previous.permissions, allow: ["touch allowed"] }, skipped],
] satisfies [string, ChannelPermissions, string][])("an unattended chat skips %s without a wait and the next allowed command runs", async (command, policy, text) => {
	const fixture = await Fixture.create();
	try {
		await fixture.request(save(policy));
		const watch = await fixture.watch({ op: "watch", approvals: true });
		let refusal: unknown;
		fixture.script(shell(command, "blocked"), request => {
			refusal = request.messages.findLast(message => message.role === "toolResult" && message.toolCallId === "blocked");
			return shell("touch allowed", "allowed");
		}, fauxAssistantMessage("Done."));
		const { submission } = await fixture.request<{ submission: number }>({ op: "ask", author: OWNER, model: MODEL, text: "Work", attended: false });
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		expect(refusal).toMatchObject({ isError: true, content: [{ text: `<harness>\n[error] Tool call blocked: ${text}\n</harness>` }] });
		expect(watch.of("approval-requests").at(-1)?.requests).toEqual([]);
		expect(fixture.log.filter(row => row.event === "command.permission").map(row => row.fields?.decision)).toEqual(["ask", "allow"]);
		expect(existsSync(join(fixture.lane.path, "blocked"))).toBe(false);
		expect(existsSync(join(fixture.lane.path, "allowed"))).toBe(true);
		await watch.stop();
	} finally { await fixture.dispose(); }
});

test.each(["Stop", "Kill", "the turn ends", "the channel closes"] as const)("a pending command never runs after %s", async end => {
	const fixture = await Fixture.create({ people: () => ({ [OWNER]: "Ines" }) });
	try {
		await fixture.request(save({ ...full, ask: ["touch *"] }));
		const watch = await fixture.watch({ op: "watch", approvals: true });
		fixture.script(shell("touch stopped", "pending"), fauxAssistantMessage("Done."));
		await fixture.request({ op: "ask", author: OWNER, model: MODEL, text: "Work", attended: true });
		const { requests } = await watch.until("approval-requests", event => event.requests.some(r => r.state.kind === "open"));
		const { requestId } = requests[0]!;
		if (end === "the channel closes") {
			await watch.stop();
			await fixture.restart();
			const reopened = await fixture.watch({ op: "watch", approvals: true });
			expect(reopened.of("approval-requests")[0]?.requests.find(r => r.requestId === requestId)?.state).toEqual({
				kind: "closed", reason: "restarted", at: expect.any(Number),
			});
			await reopened.stop();
		} else {
			if (end === "Stop") await fixture.request({ op: "stop", author: OWNER });
			else if (end === "Kill") await fixture.channel.kill(OWNER);
			else await fixture.channel.kill();
			const ended = await watch.until("approval-requests", event => event.requests[0]?.state.kind === "closed");
			const stopped = end === "Stop" || end === "Kill";
			expect(ended.requests[0]?.state).toEqual(stopped
				? { kind: "closed", reason: "stopped", by: OWNER, label: "Ines", at: expect.any(Number) }
				: { kind: "closed", reason: "turn-ended", at: expect.any(Number) });
			await expect(fixture.request({ op: "approval-answer", requestId, author: OWNER, decision: "allow" })).rejects.toThrow(stopped ? "stopped" : "turn ended");
			await watch.stop();
		}
		expect(existsSync(join(fixture.lane.path, "stopped"))).toBe(false);
	} finally { await fixture.dispose(); }
}, 15000);

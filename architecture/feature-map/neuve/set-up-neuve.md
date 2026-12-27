# Set Neuve up in a repository and keep it working

A person, or an agent the person asked, sets Neuve up in a repository, signs in the account a review runs on, turns on the capture of agent sessions, installs the skill, and later checks health and upgrades. After it, scope reads, proof and reviews work in that repository.

**Parts it touches:** Command, Graph, Web app.

## Sub-features

- **Initial ingestion target.** Choose foreground or background processing of existing history and committed state. Keep working during background processing. Mark incomplete coverage explicitly. Subsequent Git events extend that base. A partial index cannot establish absence.

- **Set up.** `neuve setup` records this copy of Neuve for the repository, checks its Graph engine can work there, and chooses the route a review runs on. *(Command, Graph)*
- **Sign in the account a review runs on.** The person signs in the model account of the chosen route. Status names a signed-in account and its expiry; the Anthropic route has only its key. *(Command)*
- **Capture agent sessions.** `neuve setup hooks` installs Git hooks and agent hooks, which tie proof, vents and commits to the session that made them. *(Command)*
- **Install the skill.** `neuve skills install` gives agents the instructions for using Neuve. *(Command)*
- **Check health.** `neuve doctor` names each missing thing with its fix, the Graph engine and the installed review desk among them.
- **Settings.** `neuve settings` reads or sets one key. *(Command)*
- **Upgrade.** `neuve upgrade` installs a release. A running Ace workspace restarts at the same address and resumes its channel workers. Standalone channel workers restart too. [Finish terminal work first](../../../apps/neuve-cli/SETUP.md#upgrading-a-running-workspace) because restarting closes open terminals. `neuve setup upgrade` brings every repository set up on the machine to the new version's steps. *(Command)*

## How a person reaches it

- Run `neuve setup` in the repository, with `--route` to choose the route, then do the sign-in it names. There are three routes: OpenAI, signed in with `neuve auth login openai` in the browser; Anthropic, with an Anthropic API key in `ANTHROPIC_API_KEY`, set in the shell that starts the worker; and Claude, a Claude subscription through Claude Code, signed in with `claude auth login`.
- Run `neuve setup hooks` and `neuve skills install`.
- Run `neuve doctor` at any time, and `neuve auth status` to see who is signed in.

## How an agent reaches it

- Only when the person asks, with the same commands, as the [shipped skill's setup reference](../../../apps/neuve-cli/skills/neuve/references/setup.md) tells it.
- An agent reads `neuve doctor` and `neuve auth status`, names the missing sign-in and its command, and stops there. It never asks for, types, copies or stores a credential, and never runs `neuve auth login openai` or `claude auth login` for the person.
- Without a terminal, setup asks nothing: a step that needs a yes is left as a "to do" line with its command, and writes nothing.

## What shows it worked

- Setup prints one line per step, marked ok, skipped, to do or failed, then what is left for the person. `git status` stays clean.
- `neuve doctor` exits 0 with every line ok.
- `neuve auth status` names the account. A review requested afterwards starts instead of waiting for a sign-in.
- `neuve skills list` says where the skill is and that it matches the command's version.

## Gotchas

- Setup writes nothing in the working tree. Its record is kept outside it.
- No command prints a token or a key to a terminal, and a key in the environment is named, never shown. `neuve auth lease` gives a token to a pipe only.
- A hook prints nothing and always exits 0, so it never blocks a commit or adds to an agent's context. Its failures go to a log.
- `neuve setup hooks` keeps hooks and settings that are not its own and backs up each file it changes.
- `neuve upgrade` refuses a copy built from source.
- An older build's worker refuses a store a newer build has used, and says so first in `neuve jobs` and `neuve worker status`.
- When setup exits 0 is [open for the owner](../../state-flows/neuve/neuve-command.md#open-for-the-owner): the skill and the code differ.

## Flows behind it

- [Setup and health](../../state-flows/neuve/neuve-command.md#setup-and-health) and [Sign-in and settings](../../state-flows/neuve/neuve-command.md#sign-in-and-settings).
- [Flow from a hook to a finished job](../../state-flows/neuve/records.md#flow-from-a-hook-to-a-finished-job) for what the hooks start.
- [Accounts and runtimes](../../state-flows/ace/ace.md#accounts-and-runtimes).

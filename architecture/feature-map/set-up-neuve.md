# Set Neuve up in a repository and keep it working

A person, or an agent the person asked, sets Neuve up in a repository, signs in the account a review runs on, turns on the capture of agent sessions, installs the skill, and later checks health and upgrades. After it, scope reads, proof and reviews work in that repository.

## Sub-features

- **Set up.** `neuve setup` records this copy of Neuve for the repository, checks its Graph engine can work there, and chooses the route a review runs on.
- **Sign in the account a review runs on.** The person signs in the model account of the chosen route. Status names the account and its expiry.
- **Capture agent sessions.** `neuve setup hooks` installs Git hooks and agent hooks, which tie proof, vents and commits to the session that made them.
- **Install the skill.** `neuve skills install` gives agents the instructions for using Neuve.
- **Check health.** `neuve doctor` names each missing thing with its fix.
- **Settings.** `neuve settings` reads or sets one key.
- **Upgrade.** `neuve upgrade` installs a release. `neuve setup upgrade` brings every repository set up on the machine to the new version's steps.

## How a person reaches it

- Run `neuve setup` in the repository, with `--route` to choose the route, then do the sign-in it names: `neuve auth login openai` in the browser for the OpenAI route, or an Anthropic API key in `ANTHROPIC_API_KEY`, set in the shell that starts the worker, for the Anthropic route.
- Run `neuve setup hooks` and `neuve skills install`.
- Run `neuve doctor` at any time, and `neuve auth status` to see who is signed in.

## How an agent reaches it

- Only when the person asks, with the same commands, as the [shipped skill's setup reference](../../apps/neuve-cli/skills/neuve/references/setup.md) tells it.
- An agent reads `neuve doctor` and `neuve auth status`, names the missing sign-in and its command, and stops there. It never asks for, types, copies or stores a credential.
- A setup step that must ask a question waits when there is no terminal, and writes nothing.

## What shows it worked

- Setup prints one line per step, marked ok, skipped, to do or failed, then what is left for the person. `git status` stays clean.
- `neuve doctor` exits 0 with every line ok.
- `neuve auth status` names the account. A review requested afterwards starts instead of waiting for a sign-in.
- `neuve skills list` says where the skill is and that it matches the command's version.

## Gotchas

- Setup writes nothing in the working tree. Its record is kept outside it.
- No command prints a token or a key. A key in the environment is named, never shown.
- A hook prints nothing and always exits 0, so it never blocks a commit or adds to an agent's context. Its failures go to a log.
- `neuve setup hooks` keeps hooks and settings that are not its own and backs up each file it changes.
- `neuve upgrade` refuses a copy built from source.
- An older build's worker refuses a store a newer build has used, and says so first in `neuve jobs` and `neuve worker status`.
- When setup exits 0 is [open for the owner](../state-flows/neuve-command.md#open-for-the-owner): the skill and the code differ.

## Flows behind it

- [Setup and health](../state-flows/neuve-command.md#setup-and-health) and [Sign-in and settings](../state-flows/neuve-command.md#sign-in-and-settings).
- [Flow from a hook to a finished job](../state-flows/records.md#flow-from-a-hook-to-a-finished-job) for what the hooks start.
- [Accounts and runtimes](../state-flows/ace.md#accounts-and-runtimes).

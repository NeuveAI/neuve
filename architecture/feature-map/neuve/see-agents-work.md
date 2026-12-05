# See which agents did the work, and what got in their way

A person sees the agent sessions Neuve captured in a repository, with their turns and the commits they made, and reads what an agent said made its session hard. An agent may say so in its own words, once per session.

**Parts it touches:** Command. Neither the web app nor Graph has a part in it.

## Sub-features

- **Captured sessions.** The agent hooks record each agent session, its subagents, its turns and the commits linked to it.
- **List the actors.** The people, agents and subagents Records knows, each with its session, its turns and how many commits it made.
- **Vent.** An agent records what is making its session difficult: unclear scope, a flaky tool, missing access.
- **Read the vents.** The person lists what agents recorded.

## How a person reaches it

- Run `neuve agents` to list agents and their sessions.
- Run `neuve vents` to read what agents recorded.

## How an agent reaches it

- Run `neuve vent <text>`, up to 2,000 characters, as the [shipped skill's proof reference](../../../apps/neuve-cli/skills/neuve/references/proof.md) tells it.
- In an Ace chat, or where the command cannot tie the call to the session, the vent tool that `neuve mcp` serves.

## What shows it worked

- `neuve agents` prints one row per person, agent and subagent, with its alias, kind, harness, model, session, parent, turns and count of commits, or "No actors recorded."
- After a vent, `neuve vents` lists it with its session.

## Gotchas

- A captured session shows in `neuve agents` only once the worker has taken in what the hooks wrote.
- Nothing is captured until `neuve setup hooks` has run. A vent outside a captured agent session records nothing and exits 1.
- One vent per session. A second is answered and the first is kept.
- A vent's text is pruned after 30 days and then reads as pruned. The record of who vented stays.
- The vocabulary's agents control, a header control that connects and disconnects agents on a branch, is not what exists today. What exists is the two lists above.

## Flows behind it

- [Proof and vents](../../state-flows/neuve/neuve-command.md#proof-and-vents).
- [Flow from a hook to a finished job](../../state-flows/neuve/records.md#flow-from-a-hook-to-a-finished-job) and [Identity](../../state-flows/neuve/records.md#identity).

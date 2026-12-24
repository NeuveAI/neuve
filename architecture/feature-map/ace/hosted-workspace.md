# Work together in a hosted workspace

Team members open the same project in a browser. They can follow a conversation, ask an agent to work on the team's server and return to the result after turning off their own computers.

**Crosses both products.** Hosted agents can [read scope](../neuve/read-scope.md) and [record proof](../neuve/record-proof.md) with Neuve. The [operator handles final review and publication](../../../docs/hosted-workspace.md#review-and-publication).

## Sub-features

- **Membership.** The team owner or operator admits people to the project and its hosted channels.
- **Channel links.** A link takes a member to a conversation after sign-in. Anyone in the channel can copy it.
- **Agent access.** The person who created the channel decides whether teammates can ask its agents to work, answer requests and stop runs.

## How a person reaches it

- On the team's network, open the team's HTTPS link in a browser. No installation is needed. From local Ace, paste the link into **Open your hosted team** under **Settings → Team** or on **Welcome to Neuve** if it’s visible. The same workspace opens in your browser.
- Sign in with GitHub or your company account. Open a channel or start one. Use **Chat** to talk to people. Mention `@neuve` to ask the agent.
- To bring someone in, follow [Invite a teammate](../../../docs/hosted-workspace.md#invite-a-teammate). For a teammate who already has access, use **Copy channel link**.

## How an agent reaches it

The agent takes the request in [a thread](work-in-a-thread.md). Its shell and file tools work in the chat's own work lane on the server. Outside a plan, a chat can push its own lane through the host. A [plan's implementer](plan-and-build.md#how-an-agent-reaches-it) lands work with `agent_land`. Agents cannot admit people or change Agent access.

## What shows it worked

- Both people see the same messages, agent work and requests waiting for an answer. Older messages can show **Teammate** if Ace has no name for the sender.
- When you send a message, confirmation clears the matching draft in your open tabs. Newer edits stay. If your browser blocks messages between tabs, check the history before resending.
- Reopen the channel link after disconnecting. The same turn may still be running, waiting for a decision or finished. If the connection dropped before you saw the reply, check the channel history before sending again. You may still see a [local draft of a message that arrived](../../state-flows/ace/ace.md#chats-questions-and-permission-requests).

## Gotchas

- Check the mode before sending a draft you reopened. To talk to teammates without asking the agent, choose **Chat** from the menu. Ace remembers that choice for this chat. Switching to Chat with **Escape** lasts only for this visit.
- Returning to sign-in clears local message drafts, even if you sign back in with the same account. Teammates see [plan comments](../../state-flows/ace/hosted-workspace.md#a-hosted-turn) as soon as you choose **Comment**.
- A link grants no access. With **Agent access** off, teammates can still read and chat. Turning it off leaves active turns running.
- Local projects and personal subscriptions stay on your machine. The team supplies the models. If none are available, use **Chat** in an existing channel and choose **Check again** on the dashboard when the operator restores access.
- If the host cannot confirm a push, check the remote branch first. Only push again if the commit is missing and still wanted. If the chat cannot save the commit or read the push log, keep the outbox and ask the operator to check it. Resolve any name conflict and verify that the [local recovery branch](../../../docs/hosted-workspace.md#review-and-publication) contains the intended commit before comparing it with the lane.
- **Nothing ran** applies to the blocked command. An earlier push may have reached the remote. A command result with a recovery warning means that command ran. An ordinary queued push can go through on the next check. A refused push or a request to replace history needs a fresh push.
- The hosted workspace has no local desktop tools, channel archive, review cards or pull request controls. [Plan and build](plan-and-build.md#how-a-person-reaches-it) explains how the channel owner starts a plan a teammate approved.

## Flows behind it

- [Sign-in and membership](../../state-flows/ace/hosted-workspace.md#sign-in-and-membership).
- [A hosted turn](../../state-flows/ace/hosted-workspace.md#a-hosted-turn) and [the chat's guest](../../state-flows/ace/hosted-workspace.md#the-chats-guest).

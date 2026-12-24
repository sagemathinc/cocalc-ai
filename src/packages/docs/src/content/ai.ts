/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

export const CODEX_CHAT_BODY = String.raw`
## Start work with Codex

Ask Codex to build, analyze, or change something in your CoCalc project. It can
inspect files, run software, and return results in the conversation. You and
your collaborators can review those results and continue with another request.

1. Open **Agents**, choose **New agent**, and enter your request.
2. Choose **Codex** in the runtime menu. Check the selected project, working
   directory, model, and payment source before starting.
3. Include the relevant inputs, the result you want, and how it should be
   checked. For example, ask for an application with specific controls and
   require the agent to exercise those controls.
4. Choose **Start agent**. See [Use the Agents workspace](/docs/ai/my-agents)
   for the first-project flow and the full set of controls.

You can also continue an existing Codex conversation from its project chat.
Starting work can use model allowance and project compute. A working directory
helps the agent locate files; it does not restrict its access to the project.

## Review the result and ask for changes

Ask for the deliverable to appear as a card in the conversation. Open it beside
the chat, inspect the result, and describe the next change. Use **Open in project**
when you want to inspect or edit the underlying files and software yourself.

A saved file preview shows the current saved file. For an interactive app,
ask the agent to open it in the project browser and share its browser card;
then try the controls. See [reviewing results and building an app](/docs/ai/my-agents)
for the complete workflow. For code changes, ask the agent to run the relevant
checks and report their output, including any failures.

Continue in the same conversation to revise the work. If you need to recover
earlier file contents, use [TimeTravel](/docs/files/timetravel) or
[Git](/docs/files/git), as appropriate for the file. Stopping an agent does not
undo changes it already made.

## Choose the next guide

- [Connect model access and choose funding](/docs/ai/connect-credentials).
- [Configure models and defaults](/docs/ai/codex-settings).
- [Guide running work, queue requests, and fork a conversation](/docs/ai/codex-conversations).
- [Set continuing goals and answer questions](/docs/ai/codex-goals).
- [Schedule work or respond to events](/docs/ai/codex-automation).
- [Connect agents through Agent Networks](/docs/ai/agent-features#agent-networks).
- [Use memory across sessions](/docs/ai/agent-memory).
- [Give an agent access to other projects](/docs/ai/cocalc-access).
- [Ask for help with an editor selection](/docs/ai/editor-agent).
- [Set notifications and inspect sessions](/docs/ai/codex-notifications).

On phones, open **Chat tools** with the ellipsis button, then choose
**Thread actions** to open the thread menu.

## Other agents

[Claude Code](/docs/ai/claude-code) is also integrated.
Use the [feature comparison](/docs/ai/agent-features) for the differences in
goals, tools, access, and controls. Other terminal agents, such as opencode,
can run in a project terminal when compatible with its software and permissions;
they provide their own interface. Hosted project images and local CoCalc Plus
can have different operating systems and installed tools.
`;

export const MY_AGENTS_BODY = String.raw`
## Start with a request

After signing in, CoCalc opens your projects list, or the page your link named.
If you have no projects, or your new account has not used one, CoCalc may open
the new-agent request box instead. Otherwise, choose **New agent** under
**Agents** in the sidebar, or select one of your agents there. If the **Agents**
section is collapsed, expand it first with the arrow to its left
(**Expand Agents**). The section lists your pinned agents, a few others (the
most recent, or the first in your custom order), and the open agent;
**All agents…** below them opens the **Agents** page with the rest. At phone
width, if CoCalc shows the sidebar instead of the request box, choose
**New agent** there. Describe a result you can inspect, such as a comparison,
document, application, or visualization. Include the relevant files and the
checks that would make the result useful.

When CoCalc opens the request box for you, it asks **What would you like to work
on?** There is no name or project to choose. Below the box, the runtime menu
starts at **Codex**; choose **Claude** there for Claude Code. For Codex, the model, thinking level, and
payment source buttons work as in the new-agent form described below. If CoCalc
asks you to verify your email, do that first. When you start typing, CoCalc
prepares a project and starts it, which can start project compute; the chat and
the named agent are created when you send, with the runtime chosen then. Choose
the up-arrow **Start agent** button, or press **Shift+Enter**, to send your
request. If the chosen runtime has no way to pay yet, the button's tooltip reads
**Sign in with ChatGPT to start** or **Connect Claude to start**, and sending
opens that sign-in instead; your request stays in the box.

In the new-agent form, type your request, then check the settings below the
box. They start from the agent you had selected, if any.

1. Click the suggested name, shown after an @, to change the agent's **Name**.
2. The folder button shows the project and working directory. Open it to change
   the **Project**, **Working directory**, or **Description (optional)**. With
   no project, CoCalc says **Your first project will be created
   automatically**, and titles that project from the first line of your
   request, or **My first project** if there is no request.
3. In the runtime menu, choose **Claude** for Claude Code; see
   [Use Claude Code](/docs/ai/claude-code).
   For Codex, click the model, thinking level, or payment source button to
   change it. When **CoCalc Membership** pays, whether chosen directly or
   automatically, the thinking level is fixed. Access, funding, project
   permissions, and resource limits still apply.
4. Choose **Start agent**, or press **Shift+Enter**. This creates the named
   agent and sends your request. It can start project compute and use model
   allowance. If CoCalc warns that the agent was created but the first request
   could not start, the request is preserved as a draft for you to inspect
   before trying again. With an empty request, the button's tooltip reads
   **Create agent without a task**; it creates the agent without sending a
   request.

If the sidebar is hidden, click the **Show sidebar** button at the top left
(the CoCalc logo with a right-pointing chevron). At phone width, use the menu
button (three horizontal lines, named Show agents for screen readers), or the
back arrow in an agent's conversation. If the sidebar has no **Agents**
section, check that **Disable all AI integrations** is off in account **AI**
settings. If that switch is not shown there, ask the site administrator whether
AI is enabled.

## Review and continue

Select a named agent to return to its conversation. Open a saved result from
the chat to inspect it beside your request, then ask the same agent for a
specific correction or another version. **Artifacts** in the sidebar helps you
find artifacts from named agents. Use **Open in project** when you need the
underlying files, software, or complete project view.

## Turn a recurring task into an app

Start in an agent conversation with a non-sensitive copy of a request tracker
that has request, owner, status and due-date columns. Put the copy in the project
using [Files](/docs/files/explorer), then give the agent its path.
Keep the original unchanged. You can start with a request like this:

> Build an app for reviewing this request tracker. Let me filter by owner and
> status and find overdue requests. Keep the input file unchanged. Open the app
> in the project browser and test those actions, including missing due dates.

On sites with the project browser, ask the agent to share the running app's
browser card in the conversation. Try a filter and inspect an overdue request.
A screenshot or saved file preview is not a running app: check that the controls
work and ask which address and process serve it. If it does not open, ask the
agent to check that process and its logs before retrying. The
[browser guide](/docs/projects/web-browser) explains access and handoff.

Then request a change, such as: "Add a view for unassigned requests and make
overdue items easier to find." Check the changed view and the original input
again. When finished, ask the agent to stop the app's server; keep the code and
output you want to continue using, and remove only disposable copies.

## Investigate a change in your data

Use a non-sensitive export of measurements you already track, with dates,
categories and values. Put a copy in the project and give the agent its path,
the units and the comparison you want. For example:

> Compare the latest complete period with the previous one. Check missing
> values and duplicates first. Show which categories explain the largest change,
> include a chart and save a short explanation of the calculation. Keep the
> input unchanged and identify any assumptions you need me to confirm.

Ask for the chart and calculation note as saved results you can open beside the
conversation. Check the date range, units, missing-data handling and at least one
aggregate against the input. If the dates or units are unclear, settle those
questions before using the comparison.

Try a follow-up such as: "Compare periods of the same length, exclude incomplete
records and show how the conclusion changes." Keep the input, calculation and
outputs together so you can revisit the result. Remove only disposable copies
when finished. For work that exceeds the project's resources, consult
[compute selection](/docs/hosts/choose-compute).

## Share an agent with people

Open the agent's actions menu and choose **Share with people…**. Select the
people to invite, then choose **Invite**. Existing project collaborators receive
a notification linking to the agent. Other people receive a project invitation;
after accepting it, they open the agent from the invitation and choose **Add to
my agents** to keep it in their own Agents list.

Participants work in the same conversation and project. Sharing does not make
an independent copy of the files or software environment. Inviting someone who
is not already a collaborator also invites them to its project. Each person can
start turns and send guidance. A turn uses the initiating participant's payment
selection: this may draw on a connected subscription, an account API key, a
shared project key, or, for Codex, available CoCalc membership funding. Check the selected
funding source before sending.

## Choose payment methods across your agents

On the **Agents** page, select your agents and choose **Set payment method…**.
You can leave a provider unchanged, select a connected credential, or have the
selected agents follow your account default. **Make this my default** changes
that provider's default as well; other agents following the default use it too.
Codex and Claude have separate choices.

For Claude, **Project secret (ANTHROPIC_API_KEY)** uses a configured project
key. Agents with project-managed credentials are not
changed by this control.

These choices belong to your account and are stored on the server, so a browser
reload does not discard them. For shared agents, another participant's choice
does not replace yours. Credentials, provider access, project permissions, and
usage limits still apply. Agent Network permission and payment authorization
are separate; see [Use Claude Code](/docs/ai/claude-code) and
[Agent Networks guidance](/docs/ai/agent-features).

## Start fresh without removing your work

Choose **Start fresh conversation…** in the agent's actions menu. **Clear
context** keeps the same thread and its earlier messages, with a **Context
cleared** marker; the next turn does not use the earlier conversation as its
context. **Start new thread** instead keeps the old conversation in another
thread. Both retain the agent's files, name, networks, appearance, and settings.

Only the account that originally registered the agent can use **Start new
thread**. Everyone following that shared agent then sees its new conversation.

This does not delete messages, undo file changes, or reset the software
environment. **Clear context** works at any time: a running turn, or a queued
message starting at that same moment, finishes with the old context; later
turns start fresh. Before **Start new
thread**, finish or cancel running and queued work, and disable scheduled work.

## Copy an agent from the CLI

From a terminal signed in to CoCalc, inspect the command's current options:

~~~sh
cocalc agent create --help
~~~

To copy an existing named agent and leave a prepared request for review:

~~~sh
cocalc agent create review-next --from review --draft-file next-request.md
~~~

Replace **review** with your existing agent's name, choose an unused name for
the copy, and put the proposed request in the local file **next-request.md**.
The copy has a forked conversation in the same project and chat file, with an
independent agent session. Its files and installed software are still shared
with the original. The draft is not sent: open the new agent, review its
settings and request, then send it when ready. The command rejects a name you
already use or a source agent it cannot find.

Check the command output for warnings: the agent can be created even if its
payment selection or draft could not be copied. If naming fails after the fork
is created, the error identifies its unnamed thread; inspect that thread before
retrying.

## Bring existing work into Agents

Only registered named agents are listed under **Agents**; existing project chats
are not imported automatically. In a project chat, choose **Name agent** to
register that thread. Naming it does not start work, grant communication with
another agent, or change who can read the shared chat.

Pin an agent to keep it near the top. You can use recent or custom ordering and
group the list by project. These list preferences are personal to your account.
To take an agent out of the sidebar without removing it, point at it there,
click its **More actions for @*name*** button (a vertical ellipsis), and choose
**Hide from Agents**. To remove it, choose **Remove from Agents…** in the same
menu and confirm with **Remove from Agents**; the conversation and artifacts
remain, but that agent becomes unavailable to its Agent Networks. Removing
frees its named-agent slot, and its name can be used again. Hiding does not
free a slot.

## Find agents on the Agents page

The **Agents** page opens from the sidebar's **Agents** entry, or from
**All agents…** below the listed agents. When the sidebar leaves out some of
your agents, the link also says how many, as in All agents (3 more)…; hidden
agents are not counted. The page's address ends in \`/all-agents\`.

**Mine** lists all of your agents, including hidden ones, and shares the
sidebar's pins. Its actions menu for each agent also has
**Remove from Agents…**. To show a hidden agent in the sidebar again, choose
**Show in sidebar** in that menu.

**Shared with me** lists agents that other people registered in projects you
own or collaborate on. Select one to open its conversation in its project.

Sort either list by **Recent** or **Name**; on **Shared with me**, **Recent**
puts the most recently registered agents first, after any you pin. To group
either list by project, open the menu that shows **No grouping** and choose
**By project**. **Shared with me** can also be grouped **By person**.

For project-chat controls and access setup, see [Open Codex chat](/docs/ai/codex-chat)
and [Connect AI access](/docs/ai/connect-credentials). For the complete workflow
index, Agent Networks, workbench results, and Claude differences, see
[Agent features: Codex and Claude Code](/docs/ai/agent-features).
`;

export const AI_CREDENTIALS_BODY = String.raw`
## What AI credentials are for

Codex and Claude Code have separate payment settings. AI in CoCalc uses your
own subscription or API key: for either, connect a personal subscription or
configure an API key. (On a site that includes AI with a membership, Codex can
also use that membership funding.) CoCalc-funded Claude is not available. Codex uses ChatGPT or OpenAI access; Claude Code uses Claude Pro/Max or
Anthropic access. Connecting one provider does not connect the other.

A model credential pays for agent work. It does not grant access to other
CoCalc projects, provision compute, or configure credentials for every script
an agent runs.

## Connect access for Codex

On hosted CoCalc, ChatGPT device sign-in, subscription usage checks, and Codex
turns using **ChatGPT Plan** need the project to reach OpenAI. Choose a project
with internet access for sign-in. This is separate from signing the CoCalc CLI
into your CoCalc account.

1. Open Codex or the AI settings area.
2. Choose **Sign in with ChatGPT** or configure an OpenAI API key.
3. Complete the device authorization or key setup flow.
4. Return to the Codex thread and start a concrete task.

If device authorization is running, keep the authorization panel visible until
the browser confirms that the account is connected.

When you sign in to ChatGPT from a chat, that chat uses the subscription you
just signed in to, also if it was set to **Automatic** or an API key before.
Your other chats keep their choice. If the subscription a chat used is no
longer connected, the chat uses your only connected subscription, or asks you
which one if you have several. It does not change to an API key or to CoCalc
Membership.

Your default subscription is the first one you connected. If you disconnect it,
the next one you sign in to becomes the default.

## Choose the payment source for a thread

Connecting credentials makes them available. On hosted CoCalc, each thread
can choose how its future turns are funded.

1. Open **Codex settings** using the **Codex** control. On phones, tap the
   button showing the model and reasoning level in the chat header.
2. Choose a payment source and click **Save**. **ChatGPT Plan**, **Project
   OpenAI API key**, and **Account OpenAI API key** appear when configured.
   **CoCalc Membership** is available only when the site and account provide
   an included allowance.
3. Check **Payment source** in **Codex settings** before submitting work.

**Automatic** prefers your ChatGPT plan, then the project API key, account API
key, and membership allowance. You can continue an established session using
ChatGPT or a personal API key without losing its context. Switching an
established personal session to membership funding is disabled: start a new
chat for the membership's constrained model profile. Returning from an
explicit source to Automatic is also disabled after a session starts.

In Lite, configure a ChatGPT plan or an OpenAI API key in account AI settings;
if both are configured, Lite uses the ChatGPT plan.

## Check usage and recover a failed sign-in

Open account **AI** settings to inspect the connection. **ChatGPT Codex
usage** appears when ChatGPT Plan is the resolved payment source. Click
**Refresh usage** to request a live check. Meters show the percentage remaining
and reset timing for each reported usage window; they are not a per-thread
spending total. Missing or unchecked usage data does not mean the allowance
is zero. The displayed account and plan help identify the connection. Hosted
usage checks and device sign-in need an available project with internet access.
If you see **This project has no internet access**, choose a project with internet
access. If you enable internet access for the same project, restart the
project before signing in again. Refreshing usage or repeating sign-in in the
same offline project cannot confirm the connection.

**Connection not verified** means a stored credential was found but the live
check did not confirm access. **Sign-in needs refresh** means that connection
needs attention before Codex can use it.

1. For an expired-authentication error, choose **Sign in again**, or update
   the OpenAI API key used by the thread.
2. Refresh usage or check the connection status again.
3. Return to the failed message and use **Submit again** when offered.

An allowance error is different from an expired sign-in. Follow its **Open
AI Settings** or usage link and check the thread's selected payment source.
Membership-funded access depends on the deployment and account; connecting
a personal plan does not increase the membership allowance itself.

For unavailable-model messages, see
[Configure Codex chats](/docs/ai/codex-settings).

## Connect access for Claude Code

1. Open an agent and choose **Claude** in the runtime menu.
2. Open Claude settings using its settings icon or payment method control.
3. Choose a payment method, such as a connected Claude Pro/Max
   subscription, an account Anthropic API key, or a project API-key secret.
4. For subscription access, choose **Connect Claude Pro/Max** and complete
   the sign-in flow. For a project key, use the Claude API-key dialog.
5. Check the selected payment method and available model before sending work.
   Changes apply to future turns, not work already admitted.

CoCalc-funded Claude (CoCalc Membership) is not available: use your own
Claude subscription or an Anthropic API key.

A personal subscription uses that provider plan's allowance;
API-key usage is billed by Anthropic. These modes have different credential
and tool boundaries: see [Claude Code access and billing](/docs/ai/claude-code).
In particular, an account API key does not authorize agent-authored network
or sensor turns, and a newly connected subscription does not load claude.ai
account connectors. CoCalc project tools are separate from those connectors.

## Use project secrets for keys

For code that calls a provider directly from a script, terminal, or notebook,
store its API key as a project secret, such as \`OPENAI_API_KEY\` or
\`ANTHROPIC_API_KEY\`. Project collaborators and project code can use these
keys. An account subscription or account-key relay is not a general
API key for arbitrary project code. Do not paste keys into notebooks, chat
messages, shell history, or committed files.

## Complete a Codex authorization request

On sites that enable this workflow, a sensitive CoCalc CLI action can show
**Codex needs fresh account authorization** in the chat, with the status
**Waiting for authorization**.

1. Keep the originating CoCalc browser tab open and choose **Approve in
   CoCalc** on the card.
2. In the authorization page, check the account shown. Follow any instruction
   to sign in with that account.
3. Use an available verification method and choose **Approve CLI Elevation**.
   Complete password or second-factor verification on that page.
4. Return to the chat and inspect the result. The waiting integrated CLI
   command retries automatically after approval, so check its state before
   requesting another attempt.

**Acknowledge** and **Snooze 5 minutes** manage the notification; they do not
authorize the action. An ordinary chat reply or question response also does
not complete this verification. Keep passwords and verification codes out
of chat.

If the request is canceled or expired, inspect the command's reported state
before asking Codex to try again. This card is conditional on site support;
it is not available for every command or deployment.

## Why this matters in CoCalc

Keep the agent's payment method, project-code credentials, and CoCalc access
permissions separate. Review the selected payment method before starting work,
and configure only the credentials the project needs. A project secret is
shared with project code and collaborators; an account connection has the
provider-specific boundaries described in its guide.
`;

export const CODEX_SETTINGS_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used the agent before.

## Understand Codex access

New chats created through the hosted CoCalc UI use full project access:
Codex can read and modify files, run commands, install software, and use the
network inside the project environment. Explicitly read-only sessions can
still be created through other supported interfaces. A working directory
selects where commands start; it is not a permission boundary.

1. Open the project whose files and software Codex should work with.
2. Open **Codex settings** using the **Codex** control. On phones, tap the
   button showing the model and reasoning level in the chat header.
3. Read the **Access** notice and include the files, intended changes, and
   constraints in your request.

CoCalc Lite offers an **Access** choice instead: **Read only**, **Workspace
write**, or **Full access**. These configure the Codex command sandbox. Read
only still permits network access. Workspace write permits workspace and
temporary-directory writes; Full access removes that command-sandbox file
restriction. Select the mode appropriate for the task and click **Save**.

## Choose model, reasoning, and speed

Open **Codex settings** using the **Codex** control. On phones, tap the
button showing the model and reasoning level in the chat header. These
settings apply to the selected thread; the compact chat controls show the
same model and reasoning level.

1. Under **Model and session**, select a **Model**.
2. Choose a **Reasoning level** from the options supported by that model.
   Recheck it after changing models, because the available levels and default
   can change.
3. Choose **Standard** or **Fast** under **Speed**, then click **Save**.

Fast is available only for supported models and uses more Codex credits.
Choose it when lower latency is worth the higher usage; Standard is the
default. Changing to a model without Fast support returns speed to Standard.

Membership-funded turns use the model, reasoning, and speed selected by
CoCalc, so those controls are constrained. Connect and select a personal
ChatGPT plan or OpenAI API key when you need other available model settings.
These choices configure future turns rather than rewriting earlier replies.

## Set defaults for new chats

To reuse your preferred model and reasoning level, open account **AI**
settings and find **New Codex chat defaults**.

1. Choose **Model** and **Reasoning**. The reasoning choices depend on the
   selected model.
2. In Lite, also choose the default **Execution mode**. Hosted CoCalc shows
   its full-project-access notice instead.
3. Click **Save defaults**.

The saved defaults are used when you create a new Codex chat. They do not
serve as a bulk edit of existing threads: open a thread's **Codex settings**
to adjust that thread. Use **Reset to built-in defaults** when you want new
chats to start with CoCalc's supplied choices again.

Review the selected thread's settings before starting a task, especially if
you changed its payment source. Membership-funded turns use the settings
selected by CoCalc even when your account defaults request another model.

## Set the parallel subagent preference

Codex can use worker agents alongside the manager handling your request.
The **Parallel subagents** button in **Codex settings** opens the same
preference as **Maximum concurrent subagents** in account **AI** settings.

1. Open either control.
2. Choose **Automatic (currently 3)** or a number from 1 through 16.
3. Allow the setting to take effect when the Codex session is next loaded.

The number describes worker agents in addition to the manager. It is an
account preference used to configure sessions, not a request to immediately
create that many workers, and not a displayed total for every session on
the account.

Higher values can consume your Codex or API allowance much faster. Start
with a value appropriate for the work and inspect session activity if you
are unsure what remains running. Changing the preference does not by itself
stop existing workers; use the session's stop controls when you need to
interrupt ongoing work.

## Refresh the models available to your ChatGPT account

When a thread uses your **ChatGPT Plan**, CoCalc can check which models that
account currently supports.

1. Open **Codex settings** using the **Codex** control. On phones, tap the
   button showing the model and reasoning level in the chat header.
2. Under **Model and session**, click **Refresh models** and wait for the
   check to finish.
3. If **Model unavailable for this ChatGPT account** appears, choose an
   enabled model. CoCalc keeps the previous selection visible instead of
   silently replacing it.
4. Recheck **Reasoning level** and **Speed**, then click **Save** before
   starting the next turn.

Refreshing checks availability; it does not grant access to additional
models. A model list can contain cached or built-in choices when a live
check has not succeeded.

**Refresh models** is specific to ChatGPT-funded threads. API-key and
membership funding do not use this account-model refresh control.

## Related guides

- [Connect AI access](/docs/ai/connect-credentials)
`;

export const CODEX_CONVERSATIONS_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used the agent before.

## Guide a running turn or queue a follow-up

While Codex is working, the composer offers **Steer** and **Queue**.

Use **Steer** to send guidance to the running turn. For example, if Codex is
editing a notebook and you notice the wrong dataset, write "Use the August
data in data/august.csv" and click **Steer**. CoCalc requests steering of the
active turn. If the turn ends at that boundary, the request can become queued
instead; check its displayed status to see how it was accepted.

Use **Queue** for a separate follow-up that should run after the current
turn, such as "After this finishes, summarize the changed cells." Type the
message and click **Queue**. It appears with a queued label while it waits.

Steering supplies an instruction; it does not undo changes already made.
Inspect the response and project state to confirm how Codex applied the
guidance. When no Codex turn is running, the composer uses **Send** for a
normal message instead.

## Manage a queued or unsent message

A queued Codex message has controls alongside its status.

1. Choose **Edit** to revise the request, then save the edit before the next
   turn starts. The saved version will be used for that turn; the UI can show
   **edited version sent** to identify it.
2. Choose **Steer** if the waiting text should instead guide the currently
   running turn.
3. Choose **Cancel** to cancel that queued request.

Check the message status after acting. Once execution has started, changing
the displayed message is not the same operation as updating a waiting
request.

A **not sent** message can be a cancelled request or a failed submission.
When **Submit again** is offered, inspect the text before using it. If an error
is reported, resolve it first, such as reconnecting an expired ChatGPT sign-in
or updating the selected API key. Read the
reported error instead of assuming that every failed request is an allowance
problem. Retrying is an explicit submission, so verify the message text
before sending it again.

## Send to an existing thread from the CLI

Use an authenticated account with project access and working Codex credentials.
Run these commands in the terminal where you installed the CoCalc CLI, using the
profile for the intended site. Check \`cocalc project chat send --help\` first;
older CLI releases may not include this command.

Identify the project, the chat document's path inside it, and the CoCalc thread
ID. Use **Thread ID** in **Codex settings**, not the adjacent **Session ID**, or
select it from the list below. Replace the example profile and chat path with
your existing site's profile and chat document:

~~~bash
export CLI_PROFILE=cocalc-ai
export PROJECT_ID='REPLACE_WITH_FULL_PROJECT_ID'
export CHAT_PATH='/home/user/research.chat'

cocalc --profile "$CLI_PROFILE" --json project chat thread list \
  --project "$PROJECT_ID" --path "$CHAT_PATH"
~~~

The JSON \`data\` array contains \`thread_id\`, \`name\`, \`agent_kind\`, and
\`archived\`. Select an existing, unarchived Codex/ACP thread. A thread ID alone
does not identify the project or chat document; provide all three values.
Inspect its model, access mode, and working directory before submitting work.

~~~bash
export THREAD_ID='REPLACE_WITH_LISTED_THREAD_ID'

cocalc --profile "$CLI_PROFILE" --json project chat thread status \
  --project "$PROJECT_ID" --path "$CHAT_PATH" --thread-id "$THREAD_ID"

cocalc --profile "$CLI_PROFILE" --json project chat send \
  --project "$PROJECT_ID" --path "$CHAT_PATH" --thread-id "$THREAD_ID" \
  'Inspect this project without changing files and summarize the next step.'
~~~

The send command saves a real user message and starts a turn when idle, or
queues it behind active work. Add \`--guidance\` only when the message should
guide a running turn; if that is no longer possible it can queue or start a
normal turn. For multiline text, use \`--stdin < request.txt\` with a local UTF-8
file instead of message arguments. Empty messages and combining \`--stdin\`
with message arguments are rejected.

A successful response returns \`data.state:"accepted"\` and a
\`data.message_id\`; it acknowledges submission, not task completion. Inspect
the thread for results and any requests requiring attention. If the CLI says
the message was saved but submission was not confirmed, inspect that message
before resending: an automatic retry could submit the work twice. The saved
message remains in the chat document, and the command does not roll back any
work already performed.

## Set the working directory and keep session context

Open a thread's **Codex settings** and find **Working directory** under
**Model and session**. Enter the directory where Codex should run subsequent
turns and click **Save**.

CoCalc initially fills the working directory from the associated workspace
root when available. A generated CoCalc chat otherwise uses the project home;
an ordinary chat uses the directory containing its chat file. This matters
when a project contains several repositories or related analyses. If you
explicitly clear the directory setting, submission instead falls back to the
chat file's containing directory. Set the directory explicitly when its choice
matters to the task.

A workspace can use its generated chat or an existing chat selected with
**Use current chat tab** in the workspace editor. Its **Agent** button opens
the latest agent thread associated with that workspace chat. If there is no
agent thread yet, open **Chat** and start a Codex turn there first.

**Session ID** is an advanced continuity setting. Keep the existing value
when you only want to change directory. Clearing this field is not a reliable
conversation reset: CoCalc can recover the live session ID from the thread.
Start a new Codex chat when you need fresh conversation context. Workspace
selection does not change project permissions.

## Fork a chat to explore another approach

Use a fork when you want a new conversation that starts from an existing
Codex session's context.

1. Open the source chat's thread menu and choose **Fork chat…**.
2. Enter the **New chat name** and click **Fork**.
3. Continue in the new chat with the alternative task or approach.

CoCalc creates a new chat linked to the original. For a Codex chat with an
existing session, it forks the agent session and carries its context and
configuration into the new one. The visible new chat starts empty: earlier
messages are not copied into it. A link points back to the source discussion.
Without an existing Codex session ID, configuration and linkage can be copied,
but there is no model-session context to fork.

The fork is a conversation/session fork within the same project. It does
not create a separate copy of project files or a Git worktree. Changes made
from either chat therefore concern the shared project environment. Use
separate directories or an explicitly prepared repository checkout when
your experiment requires separate file state, and verify the new thread's
working directory before asking it to edit files.

## Related guides

- [Connect AI access](/docs/ai/connect-credentials)
- [Configure Codex chats](/docs/ai/codex-settings)
`;

export const CODEX_GOALS_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used the agent before.

## Set and manage a Codex goal

A goal gives a Codex chat thread an objective to keep working toward across
automatic continuations.

1. In the Codex thread's composer, click **Set goal**.
2. Describe the outcome in **What should Codex accomplish?**
3. Optionally expand **Budget and usage** and enter a positive whole number in
   **Token budget (optional)**. Leave it blank for no goal token budget.
4. Click **Save goal**. If the thread is idle, send a message to start its next
   turn.

Click **Goal: ...** to edit the objective or budget and inspect the reported
tokens used and elapsed minutes. Changes apply during a running turn or when
the next requested turn starts; they can remain **pending** until then.
Opening the goal dialog does not start Codex. A failed change is shown in the
control and its error appears when you reopen the dialog.

Use **Pause** to prevent automatic continuation while allowing the current turn
to finish. **Stop** also interrupts the current turn and requests that its active
goal be paused. Use **Resume** to reactivate an unfinished goal; if the thread is
idle, start another turn for the change to apply. Editing a paused goal's text
or budget alone does not resume it.

Choose **Clear goal** in the dialog to remove the goal. Use **Stop** as well if
you need to interrupt work already running.

## Answer questions from Codex

When Codex needs your input, an orange badge can mark the conversation in the
chat list. Open that conversation to see its pending requests above the messages.

1. Read the request's status. A blocking question pauses the current turn.
   For an asynchronous question, Codex may continue working while it waits;
   your response is added to the conversation as a user message.
2. Answer every question. Choose a suggested answer, or use the text field
   when one is offered.
3. Choose **Send response** and check the status. **Response submitted** means
   your response is saved and is waiting for Codex to accept it. Follow the
   conversation to see what happens next.

Choose **Decline** to tell Codex you will not answer the question.
**Acknowledge** suppresses a pending email notification, while **Snooze 5 minutes**
delays it when email delivery is enabled. Both leave the question open; a
paused turn still needs a response.

If a disconnected request offers **Continue with this answer**, use it to
submit the saved response again. If the request card is no longer available,
send your answer in the conversation.

In **CoCalc Lite**, requests are available within the project. Cross-device
inbox and email delivery are unavailable.

## Related guides

- [Connect AI access](/docs/ai/connect-credentials)
- [Configure Codex chats](/docs/ai/codex-settings)
`;

export const CODEX_AUTOMATION_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used an agent before.

## What a sensor is

A **sensor** is an agent on a schedule, without the model. It does a cheap
check, or nothing at all, until something is worth a turn, then **wakes** the
agent with a normal turn. It runs with the access you gave the agent in its
**Connectors** menu (CoCalc access, GitHub, Cloudflare), and no more. If you
know what your agent can do, you know what its sensors can do.

There are three kinds:

- **Scheduled prompts**: a prompt sent to the agent on a schedule, such as a
  weekday 07:00 briefing. You set these up yourself.
- **Watchers**: CoCalc's own one-shot checks that an agent sets for itself
  (for example "wake me when the CI checks on this pull request finish", or
  "run this build in a terminal and wake me when it exits"). They need no
  approval. They send one wake when the condition is met or the wait expires.
  Event watchers wait up to 24 hours by default; the agent can choose 1–72
  hours. A reminder set for a particular time uses that time instead.
  [Set a watcher](/docs/cli/scheduled-agents#wait-for-something-set-a-watcher)
  explains the commands and delivery options.
- **Scripts**: a small program the agent writes to watch something over time,
  such as new GitHub issues. You approve the exact script first.

Sensors work with Codex, Claude Code and other agents registered in a project.
They need a project with internet access, which comes with a paid membership.
Your membership also sets how many sensors a project may run, how often they
may run, how many watchers your agents may have at once (in total and per
agent), and how many agent turns all of your sensors and watchers may start in
any 24 hours (each sensor can also set a lower limit of its own). Each wake is
a turn paid by the person who set up or approved the sensor.

## Schedule a prompt

Open the chat's **Connectors** menu (the plug button next to the message box),
choose **Sensors**, then **Schedule a prompt**. Give it a title and the prompt,
choose **Daily at** (times in your time zone) or **Every** some minutes, and
optionally **Weekdays only**. Each scheduled turn starts with
"[Scheduled prompt]", so the agent knows why it is running.

## Approve a script

Ask the agent for what you want watched, for example "tell me when someone
opens a GitHub issue labeled urgent, checking every 30 minutes". The agent
writes the script, tests it, and proposes it. In the **Sensors** dialog the
proposal shows its purpose, schedule, limits, the access it uses and the
complete script.

- A script runs like one of the agent's commands: in this project's software,
  as you, with only the connectors it lists, if you turned them on for the
  agent. Read it before you click **Approve and run**.
- **Reject** discards the proposal.
- Any change the agent proposes later needs approval again. The approved
  version keeps running until you approve the change.
- If the project's software (its RootFS image) changes, script sensors pause
  until you review and resume them.

A script's data comes from outside sources, so its wakes say that they are
not from a person and that the data is information, not instructions.

If the agent has not started on a sensor's wake yet (it may be busy with
another turn), the sensor holds its later wakes and sends them together in
the next one: one turn with everything, not a queue of turns. A scheduled
prompt is skipped while the previous one still waits.

## Watch and control sensors

The same dialog shows each sensor's status, last run and outcome, the next
run, and how many times it woke the agent today (UTC).

- **Run now** runs it once, outside its schedule.
- **Pause** stops scheduled runs; **Resume** starts them again. Whoever
  resumes a sensor takes over its approval, so its runs and wakes are then
  theirs. Watchers run once and can't be resumed; ask the agent to set a new
  one.
- **Run log** lists recent runs with their output and errors, and which
  connectors each run was given. The agent can read its own sensors' logs
  too.
- **Delete** removes the sensor and its log.

A sensor pauses itself after five failed runs in a row, when its approver
loses access to the project, when a connector it uses is turned off, or when
the project loses internet access. The dialog shows the reason, and the
person it runs as gets a notification.

## Scheduled thread automations

Sensors replace the earlier scheduled thread automations, which no longer run.
Schedule a prompt for the same job instead.

## Related guides

- [Goals and questions](/docs/ai/codex-goals)
- [Notifications and session activity](/docs/ai/codex-notifications)
`;

export const CODEX_NOTIFICATIONS_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used the agent before.

## Get notified when an agent needs you

CoCalc does not notify you when an agent's turn finishes successfully. Check
the chat to see finished work. For every agent, CoCalc notifies you when an
agent needs your attention, for example to answer a question or approve an
action, and when a turn fails. A turn paused by a usage limit gets a shared
notice instead, described below.

An agent's question never pauses its turn. The agent goes on with other work,
or ends its turn, and your answer reaches it later as a new message in the
conversation (or as guidance, if the turn is still running).

In account settings, open **Communication** and find **Codex and agents** under
**Notifications**. Its table has two rows, **Needs attention** and
**Turn failed**. Each row has its own **Inbox**, **Toast**, **Browser**, and
**Email** controls. **Email** can be **Off**, **Immediately**,
**Daily digest**, or **After 5 minutes unresolved**. These settings apply to all
of your agent threads; there is no per-thread setting for agent notices.
**Mute chat** in a thread's menu stops notices about collaborators' new replies
in that thread; it does not affect agent notices. Changing a setting does not
withdraw a notice already produced.

When a usage limit pauses agents, CoCalc sends one notice for all of them
instead of an error notice for each. It says that their turns are paused and
resume automatically when the limit resets. The **Needs attention** and
**Turn failed** rows do not apply to this notice.

Delivery depends on the enabled channels and site settings. CoCalc can show a
toast while its page is visible or a browser notification while it is hidden.
Browser delivery also needs browser permission; use **Enable browser notifications**
and **Test notification** in account settings. CoCalc suppresses the extra toast
or browser alert when you are directly watching that thread.

In CoCalc, a failed turn's notice names the agent, for example
**Codex turn ended with an error**. Browser notifications use generic titles,
such as **Agent needs your attention**, **Agent turn paused**, or
**Agent turn finished**, which is also the title for a failed turn. When the
thread belongs to a named agent, toasts and browser notifications start with
its name, for example **@helper · Agent turn finished**. Open CoCalc to inspect
the outcome. The end of a turn does not establish that every
background command or descendant agent has stopped. Inspect the account's
Codex sessions panel when you need to confirm remaining activity.

## Inspect and stop Codex sessions

Open account **AI** settings and choose **View Codex sessions**. The panel
groups recent turn records by session. Active or unconfirmed turns take
precedence over completed turns in the status column; model, payment source,
and update time come from the latest turn. Use **Open chat**, when available, to
return to its chat file. Some records omit details you cannot access.

The list and account stop request operate on a bounded set of recent records,
not an exhaustive inventory or an instant guarantee that all account activity
has ended. Refresh and inspect the reported outcome after requesting a stop.

1. Click **Refresh** to update the list.
2. Use a row's **Stop all** control to request interruption of that session,
   or **Stop all active or uncertain** for the account-level stop action.
3. Read the result and refresh again if interruption could not be confirmed.

An **uncertain** state, stale heartbeat, or failed interrupt can mean CoCalc
cannot yet establish whether AI activity has ended. The panel keeps those
records visible as possible ongoing resource use. It can also report active
descendant threads or background commands, with a warning that usage may
continue.

Treat an interruption request as pending until the status confirms its
outcome. A finished manager response alone does not establish that all of
its reported descendant work has ended.

## Related guides

- [Connect AI access](/docs/ai/connect-credentials)
- [Configure Codex chats](/docs/ai/codex-settings)
`;

export const EDITOR_AGENT_BODY = String.raw`
Start with [Open Codex chat](/docs/ai/codex-chat) if you have not used the agent before.

## Point an editor request at the right content

An editor's **Agent** button can attach context from the current frame to your
request. Make the intended target clear before opening the popup.

1. In a text editor, select the passage or code you want to discuss or change.
2. If nothing is selected, put the cursor near the relevant text and describe
   the location in your request.
3. Open **Agent** and state the desired result and any constraints.
4. Follow the request in the agent chat and review changes in the document.

Supported editors choose the current selection or a narrower cell or page
context when available, falling back to document content. Text-editor
requests can include the file path, source-line range, and cursor location;
line precision depends on the editor.
Selected context guides the request; it does not restrict the agent's project
access. Long excerpts may be shortened; the agent is instructed to inspect current
live content before editing.

When a terminal frame provides a live session ID, the request identifies that
session. The agent can inspect and write to it, so describe whether you want an
explanation or a command executed. The terminal's file path alone does not
identify the running shell.

## Choose where an editor request goes

Before sending a request from an editor's **Agent** popup, check its destination
and submission controls.

1. Use **Recent agent sessions** to select the conversation that should receive
   the request. Continue an existing session when its earlier discussion is
   relevant.
2. When offered, choose **New agent thread** to begin with fresh conversation
   context. The editor title-bar and kernel-installation popups offer this
   choice; other helper dialogs may show only recent sessions.
3. Leave **Automatically submit to Agent** checked to send the request when you
   choose **Send**.
4. Uncheck it to place the prepared request in the agent chat's composer. Review
   or extend the message there, then send it from the chat when ready.

The popup remembers recent-session choices for its project, file, and type of
request. The automatic-submission preference is stored in the browser and is
shared by popups using that control. Check both controls when moving between
unrelated tasks. Error-repair dialogs have their own explicit confirmation and
may not offer the checkbox.

## Inspect a generated agent prompt

Some CoCalc workflows prepare an agent prompt alongside your composer
message. When that prompt is present and you have input, the composer
shows **Agent Prompt**.

1. Click **Agent Prompt** to open **Full agent prompt**.
2. Read the prepared text and edit any task details that need correction.
3. Choose **Copy** to copy the draft, **Save** to keep your changes in the
   composer, or **Cancel** to close without applying those edits.
4. Return to the composer and submit the request when ready.

Saving this dialog updates the prepared prompt; it does not submit a new
turn by itself. Use it to review the context supplied for that submission,
especially file paths or task-specific instructions generated by the
workflow. The button is conditional, so an ordinary chat may not show it.
It is an editor for this prepared prompt, not a viewer for every instruction
inside the agent runtime or a way to revise an already-running request.

## Open and reuse a generated image

When the Codex runtime provides image generation, its result can appear as a
**Generated image** entry in the turn's activity. These controls describe a
returned image; they do not mean every model or account has image generation.

1. Find the **Generated image** entry for the request.
2. Read any displayed status and revised prompt to identify the result.
3. If **Open image** is available, use it to open the stored image in another
   browser tab.
4. Choose **Copy** beside that link to copy an image reference for reuse in
   Markdown. Paste it into your intended document or conversation and check the
   result there.

When an uploaded image link is unavailable but the runtime reports a saved
path, the activity entry shows that path instead. Use the path to locate the saved
file when accessible. A failed, declined, or cancelled status is not a
completed image. If no usable image link or file is available, continue the
conversation with the agent rather than assuming the output was saved.

## Related guides

- [Connect AI access](/docs/ai/connect-credentials)
- [Configure Codex chats](/docs/ai/codex-settings)
`;

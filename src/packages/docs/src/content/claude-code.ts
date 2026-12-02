/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

export const CLAUDE_CODE_BODY = String.raw`
## Work with Claude Code

Claude Code works in a CoCalc project from the Agents workspace, unless the
site has turned it off, and some capabilities differ from Codex. Like Codex,
it runs in the project's own container as the project user: its processes show
in the project, and the project's MCP servers, skills and Claude Code settings
work as configured there. Choose Claude in the runtime menu and a payment
method in its settings; the sections below explain each access option and its
permissions. Start in a project whose files you can restore and whose
collaborators and code you trust.

See [Agent features: Codex and Claude Code](/docs/ai/agent-features) for the
feature-by-feature comparison, including known messaging limitations.

## Start a conversation

1. Choose **New agent** in the sidebar's **Agents** section (expand it if it is
   collapsed), and select a project. If CoCalc instead shows a form that asks
   **What would you like to work on?**, it prepares a project for you.
2. In the runtime menu below the request box, select **Claude**, then open its
   settings icon to configure Claude Code.
3. Choose a payment method in settings, such as a connected Claude Pro/Max
   subscription, an account API key, or a project API-key secret.
4. For a project key, use the Claude API-key dialog. For a subscription, use
   **Connect Claude Pro/Max** and complete the sign-in flow.
   Never paste credentials or login codes into a chat message.
5. Choose the model and effort in the composer before your first turn. Available
   options load automatically; loading is not a request to reconnect your account.
   Paste an image or ask Claude to inspect a small file and run a test.

Your selected credential is bound when a turn is admitted. Changing the
selection applies to subsequent turns; it does not change an already admitted
turn. A model saved under a different credential may be unavailable; choose a
model advertised by the current session.

## Composer settings and subscription usage

The composer shows the project and working directory, advertised model and
effort selectors, and payment method for your next turn. **Fast on** appears
only when fast mode is selected. Use the settings icon or payment method to
open settings. **Speed** offers **Standard** and **Fast** where available.
Model options load automatically when needed; **Refresh** in settings retries
discovery. If the host cannot report the model, CoCalc says it is unavailable
rather than guessing. Settings do not change a turn already running or queued.

Hover over or keyboard-focus **Claude subscription** to see your five-hour and
weekly usage percentages and reset times. These are account-wide subscription
windows, not a per-agent token budget. Claude reports them with each response
during a turn, and CoCalc saves the latest report with your subscription, so
the popover opens instantly. It shows when the numbers were updated: they are
as of your most recent Claude turn in CoCalc, and do not include use elsewhere
(claude.ai or other apps) since then. A window that has reset since that turn
says so. **View usage on Claude** opens Claude's own, always-current usage
page. API-key modes do not have subscription usage bars.

In settings, expand the help sections for access, billing, and runtime details.

### Claude account connectors

claude.ai account connectors are not available: the long-lived token CoCalc
stores for a subscription (see below) can run models but cannot load your
claude.ai connectors, and Claude Code in the project leaves them disabled. If
you connected a subscription with an older full sign-in, reconnect it in
Claude settings. Claude Code can use the project's own configured MCP servers
and skills instead.

## Security model

Claude Code runs in the project itself. See
[Claude subscriptions when Claude Code runs in the project](/docs/ai/claude-subscription-in-project)
for how your subscription or account API key stays outside the project and
what sharing the project with collaborators means.

### Project access and approvals

Claude has full project access. It can read and edit files, run commands,
access project secrets, and send project content to external services. CoCalc
does not ask for approval before each tool or shell command. The project is
the collaboration and execution trust boundary: only use Claude Code with
collaborators, repository instructions, skills, and code you trust.

Credential isolation protects the credential material described below. It does
not make project contents confidential from Claude, its provider, or other
project collaborators, and it does not protect against destructive commands.

### Project API-key secret

The selected ANTHROPIC_API_KEY is a project secret, and Claude Code uses it
directly in the project. Project collaborators and code running in the project
can read, copy, and use the key. Anthropic bills
the key owner. Removing the secret from CoCalc cannot revoke copies already
made; revoke or rotate the key with the provider when necessary.

### Account API key

CoCalc keeps the account-stored key value outside the project. Claude Code's
requests go through a relay on the project's host, which attaches the key. Project code does not receive the
key value from this relay. However, while the relay is active, project code
and collaborators can use it to make provider requests and incur charges on
the key owner's account. Selecting this mode authorizes that project-level
use of your billing authority. Hidden key bytes do not mean exclusive use by
one agent or a separate spending allowance for each collaborator.

The Claude session is pinned to the selected CoCalc relay; project settings
must not silently select another credential or provider route. The relay
revalidates its exact account credential before each new provider request and
rejects requests when authority cannot be verified. Revocation cannot undo
requests already accepted by the provider. A retained session may keep the
relay available between turns; stop the agent session or revoke the credential
when you no longer authorize its use.

### Claude Pro/Max subscription

Connecting runs Claude's own long-lived token sign-in (the same as
\`claude setup-token\`): you sign in on Claude's site and paste the code back,
and CoCalc stores the resulting token, valid for one year, encrypted with your
account. Unlike a normal sign-in it has no refresh token, so any number of
agents can use it at the same time without signing you out. The token only
runs models: it cannot report your email or plan to CoCalc, and it cannot load
claude.ai connectors. Use it with a Claude Pro or Max subscription; Team and
Enterprise plans are not supported here, so use an Anthropic API key instead.
Since CoCalc cannot read the plan, you can name the subscription (for example
"Max 20x") under the credential picker in Claude settings.
Disconnecting removes CoCalc's copy; revoke the token itself from your Claude
account if you suspect it was exposed.

Your Claude subscription credential belongs to your CoCalc account and stays
outside the project. Claude Code runs as the project user, and its model
requests go through a relay on the project's host, which swaps in your token.
In shared projects, review the collaborator warning before continuing. The
[project-runtime guide](/docs/ai/claude-subscription-in-project) explains the
sharing risks and the separate CoCalc CLI credential.

Work accepted by this agent consumes the selected subscription's usage
allowance. Agent Network authorization and recipient payment authorization
are separate requirements: a valid sender identity does not select a recipient's
subscription. Choose a payment method for the recipient agent, or set an
account default. Network turns use that account's stored payment selection,
including its claude.ai connector preference, with authorization rechecked
at delivery. If no stored selection is available, CoCalc falls back to that
account's most recent human turn in the recipient
thread; it may ask you to send a message with the selected payment method first.
Never work around a rejected delivery by borrowing another account's credentials.

### Auto: several Claude subscriptions

Choose **Auto: choose a Claude subscription for each turn** for an agent, or
for many agents with **Set payment method** on the Agents page. Each turn then
runs on one of your subscriptions: one where a large turn (learned from your
recent turns) still fits in its five-hour window, preferring the week that
resets soonest, and staying on the same one unless another has much more room.
When a turn reaches a limit it continues on another subscription; if all are
at their limits, it waits for the first to have room. Auto's settings choose
which subscriptions it may use and show how long your weekly limits last.
Pinned agents never move.

Claude reports a subscription's limits only with a model reply, so a
subscription you also use elsewhere can show an old reading. To keep the
readings fresh, turn on **Check my Claude subscriptions' limits for Auto** in
Claude Code settings: CoCalc then sends a small request (a one-word reply)
through each connected subscription whose reading is more than 4 hours old,
which uses a little of that subscription's allowance. It is off by default,
and while it is off CoCalc sends no such request.

CoCalc checks credential authority when admitting and running work. See
the [project-runtime guide](/docs/ai/claude-subscription-in-project) for how
disconnecting affects relay requests. Disconnecting cannot undo completed work
or provider usage. Revoke the token in your Claude account if you suspect
credential compromise.

### Billing and cancellation

Check the displayed credential before starting work.
Provider plan limits and any enabled extra-usage billing apply; CoCalc does
not promise a hard spending cap. Configure limits at the provider and monitor
usage there. Subscription access and API-key billing are distinct choices.

Cancel stops the current turn. For what happens to commands when an agent
ends, and to its CoCalc CLI credential, see the
[project-runtime guide](/docs/ai/claude-subscription-in-project).

Cancellation cannot roll back file changes, external requests, or charges
already incurred. Project-owned terminal services have a separate lifecycle
and may require separate cleanup.

## Capabilities and current limits

- Text and pasted images are supported.
- The CoCalc skill supplies project-aware CLI guidance. It is installed as a
  Claude Code skill in ~/.claude/skills/cocalc unless the project has its own,
  and Claude reads the project's CLAUDE.md files as Claude Code does.
- Claude Code's commands run in the project with a scoped CoCalc CLI
  credential. This is separate from the Anthropic credential; CLI actions
  remain limited by its authority.
- Claude Code's own tools work as in Claude Code, including web search, web
  pages (fetched with the project's network access), and its task list,
  shown as a checklist in the activity log.
- Claude Code's own file-based auto-memory is off. Use CoCalc agent memory
  instead.
- Guidance you send while Claude works is delivered at its next step, the same
  as in the Claude Code CLI. It does not cut off the current reply or tool call.
- Live guidance requires adapter support; other messages queue. Continuing
  goals and asynchronous question cards are not supported by this
  integration. Sensors and watchers can wake a registered Claude agent;
  Claude Code wakes work with a personal Claude subscription, not an account
  API key. See [sensors](/docs/ai/codex-automation) and the rating in
  [Agent features](/docs/ai/agent-features).
- A background subprocess finishing does not automatically wake a completed
  CoCalc turn. Ask Claude to wait for completion or explicitly check its status.
- Registered Claude agents can discover network peers and exchange messages
  with the CoCalc CLI. Account API-key network turns are rejected by
  admission. See the
  [coordination comparison](/docs/ai/agent-features#agent-coordination).
- Custom ACP harnesses (an agent executable you configure yourself) are not
  available. An existing conversation with a custom harness still opens, but
  cannot run new turns.
- CoCalc-funded Claude (CoCalc Membership) is not available. Use your own
  Claude subscription or an Anthropic API key.

## Troubleshooting and agent-readable help

### Long commands and background services

Claude Code runs commands with its own tools, as ordinary project processes.
Run builds and tests in the foreground rather than detaching them merely to
get past a tool wait. For intentionally persistent services or interactive
input, use CoCalc's existing project terminal facilities: inspect
\`project terminal --help\` through the installed CLI. Do not copy a turn's
credential into a detached process. A project restart can stop these
processes too.

If a session fails after a restart, retain the error and agent identity and
report them to the site administrator. Avoid blindly resending a turn whose
execution outcome is uncertain. Missing model options, expired credentials,
and unavailable runtime setup should be resolved before retrying.

This page is part of the shared CoCalc documentation catalog, available to
humans at /docs/ai/claude-code and through the cocalc-cli docs commands. Agents
can search for "Claude Code" and read this entry instead of relying on a
short warning shown during setup.

    cocalc docs search "Claude Code"
    cocalc docs show ai/claude-code

See also [Agents](/docs/ai/my-agents) and
[AI access](/docs/ai/connect-credentials).
`;

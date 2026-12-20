# pi-supervisor-mode

A standalone Pi extension for leading work through background subagents. The lead keeps the plan and decisions, delegates independent work, and reviews results. Agent roles and models come from your own Pi and [pi-subagents](https://github.com/tintinweb/pi-subagents), not this package.

This README describes the upcoming stable 0.2.0 release. Until it is published, npm installations may still receive an earlier version.

## Install

Requires Node.js 22.19 or newer and a working Pi installation. Install the coordination tools first, then this package:

```sh
pi install npm:@tintinweb/pi-subagents
pi install npm:pi-supervisor-mode
```

After 0.2.0 is published, the npm command installs the stable release. Alternatively, use `pi install git:github.com/kazimshah39/pi-supervisor-mode` for Git. To select a released tag, use `pi install git:github.com/kazimshah39/pi-supervisor-mode@v0.1.0`. Use only one source for this package, not both an npm or Git install and a local or direct extension load. Restart Pi or use `/reload` after changes. The installed pi-subagents documentation consulted for this package is version 0.27.0.

## First use

No supervisor configuration is required. Start Pi with an available model, then:

```text
/supervisor on
/supervisor status
/supervisor off
/supervise Review the implementation and report the findings
```

With no configuration, `/supervisor on` enables supervision using the current model. With configured leads, it selects a matching alias or the configured default; `/supervisor on <alias>` explicitly selects a lead. `/supervise [--alias] <task>` runs one task in supervisor mode; for example, `/supervise --main Review the implementation`. An explicit alias must be configured. Start from an idle session. Strict mode requires the three coordination tools enabled; full mode does not require them for activation. Session mode remains active until turned off; task mode ends after a final answer when no agents or messages remain pending. An abort, error, or pending work can leave it active; check status and turn it off when appropriate.

Provision any custom roles and model choices through [pi-subagents custom agents](https://github.com/tintinweb/pi-subagents#custom-agents), including project `.pi/agents/` or the Pi agent directory. Built-in pi-subagents roles can be used without copying role files. This package does not bundle roles.

By default, supervisor mode uses the strict profile: the lead coordinates with only `Agent`, `get_subagent_result`, and `steer_subagent`. Independent assignments can run in parallel; background completion notifications drive follow-up work rather than polling or sleeping. Pending work is not a completed result. Errors and partial results need explicit handling; verify important outcomes instead of assuming success. Turning supervision off does not cancel outstanding agents.

Set `{"toolMode":"full"}` in `supervisor-mode.json` to opt into the full profile. Use the same `/supervisor on` and `/supervise` commands; there is no new command. During supervision, Pi's normally available tools remain available, including goal tools if enabled and their extension is installed. This package imposes no supervisor restrictions on payloads, tool calls, or Agent routing in this profile. It still prefers delegation, and model and task status and session restoration remain in place. Full mode does not enable tools independently restricted or hidden by Pi or other extensions; explicit configuration and other providers remain in effect.

Supervisor mode is saved in the session and can be restored when that session is reopened; this does not mean running jobs survive `/reload` or exit. A valid configured `toolMode` is authoritative on every restore (`/reload`, resume, fork, tree). A saved strict or legacy session (one with no recorded `toolMode`) migrates to full when the configuration says `full`, and a saved full session tightens to strict when it says `strict`. One notice is shown when a session migrates. Tool recovery is conservative: the exact previous tool loadout may not be recoverable, especially on reload in SDK hosts or unsupported CLI versions. Check available tools after migration; this does not override Pi or other extensions. Running `/supervisor on` while supervision is already active switches it to the configured mode instead of doing nothing. `/supervisor status` and the status bar always show `STRICT` or `FULL`. If the configuration is missing or invalid, access is never widened: a saved strict session stays strict, and a saved full session falls back to coordination-only tools until you fix the configuration or use `/supervisor off`. Check pi-subagents' saved records and interrupted-run status before resuming or starting replacement work; do not treat a restored pending count as proof that jobs are still running.

## Optional configuration

Create `<Pi agent dir>/supervisor-mode.json` (normally `~/.pi/agent/supervisor-mode.json`). All fields are optional; see [example.json](example.json) for a minimal valid example. Its provider and model are placeholders: replace them with an available Pi `provider/model` before selecting that alias. Remove `leads`, `defaultLead`, and `leadThinkingLevels` to keep the current model without aliases.

| Field | Purpose |
| --- | --- |
| `toolMode` | `strict` (default) or `full`; see the profiles above. When valid, it decides the mode on every activation and restore. |
| `leads` | Map lowercase aliases to `provider/model` strings. |
| `leadThinkingLevels` | Optional map of configured lead aliases to Pi thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. For example, `{"opus":"high"}` requires an `opus` entry in `leads`. Pi may clamp a level to model capabilities. |
| `defaultLead` | Configured alias to fall back to when no alias matches the current model. |
| `roles` | Nonempty allow list of subagent role names. |
| `excludeByLead` | Map configured lead aliases to role names excluded for that lead. |
| `blockedRoles` | Role names to block. |
| `enforceInNormalMode` | Apply Agent role, resume and escalation routing checks outside supervisor mode; default `false`. This does not restrict normal-mode tools to the three coordination tools. |
| `resumePins` | Map role names to `{ "model": "...", "thinking": "..." }`; thinking is optional. Resume checks the recorded pi-subagents `modelName` display label and, if specified, thinking tags. |
| `escalation` | `{ "role": "...", "categories": ["..."], "blockerCategory": "...", "priorRoles": ["..."] }`; `blockerCategory` is optional and must be listed in `categories`. |
| `instructionsFile` | Path to additional strict supervisor instructions. |
| `fullInstructionsFile` | Path to additional full supervisor instructions. If the file cannot be read, full mode uses its built-in guidance and warns. |
| `planning` | `{ "skillFile": "...", "templateFile": "..." }`; `templateFile` is optional. |

A configured lead thinking level is opt-in. It applies when that lead is selected, including one-task supervision and restored sessions; when supervision ends, the prior model and thinking level are restored. Aliases without a configured level do not opt in.

Relative file paths resolve from the Pi agent directory; `~/` expands to the home directory. With no role list, roles are allowed except `Plan` and `Planner`, which are blocked when routing checks apply: the lead owns planning. By default those checks apply only in strict supervisor mode; the full profile does not apply them during supervision. When routing checks apply, resume requires the exact recorded agent ID and original role on the current session branch.

An invalid configuration prevents activation. If a session restores supervision with an invalid configuration, supervision remains guarded and turns are aborted until you fix the configuration and reload, or use `/supervisor off` to restore normal tools. An invalid or missing configuration never widens access: a saved full session falls back to coordination-only tools, and you can recover with `/supervisor off`.

When routing checks apply, a resume pin compares the recorded display label case-insensitively with the configured `model` string, or the part after its first slash. It does **not** verify a provider or model ID. A display-label change can reject a valid resume, while different providers sharing a label can pass. Treat pins as a guardrail, not provider identity verification; a missing recorded label also fails the check.

When escalation policy is configured and routing checks apply, a prompt for its role must start with this line and then a newline and a nonempty brief:

```text
Escalation: CATEGORY | PRIOR | ACTION -> RISK
A scoped description of the work.
```

`CATEGORY` must be configured; `PRIOR` is `none` or an exact eligible prior agent ID on the current branch. A blocker category requires an exact ID of a completed eligible assignment whose report begins with `Blocked`, `Partial`, or `Fail`/`Failed`. `ACTION` and `RISK` must each be 8–100 characters, contain a letter, and differ. The checks validate structure and recorded state, not whether the escalation or its claims are justified.

## Trust and privacy

This is coordination, **not a sandbox or security boundary**. Pi extensions execute with your user permissions and can access prompts, files, credentials and session history. Review package and role sources before installing them; existing approval requirements still apply. Subagent prompts and results may be stored in session records and sent to the selected model provider. Review your Pi, pi-subagents and provider settings before sharing sensitive material.

## Update, remove and develop

```sh
pi list
pi update --extensions
pi remove npm:pi-supervisor-mode
```

Use the exact configured source when removing. A pinned Git tag stays pinned during updates; change the configured source to move to another ref. See [Pi packages](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/packages.md) and [Pi extensions](https://github.com/earendil-works/pi-mono/blob/main/packages/coding-agent/docs/extensions.md).

For local development, clone the repository, run `npm install`, then `npm run check` (typecheck and tests). Install the local directory with `pi install ./pi-supervisor-mode`, or use `pi -e ./pi-supervisor-mode` for one invocation. Local packages are not copied and their dependencies are your responsibility. Do not load local, npm, and Git copies together.

Licensed under [Apache-2.0](LICENSE).

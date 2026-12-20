# Changelog

## [0.2.0]

- Add an opt-in full tool profile with `{"toolMode":"full"}` in `supervisor-mode.json`; strict remains the default. Existing `/supervisor on` and `/supervise` commands use the configured profile.
- In full supervision, Pi's normally available tools remain available, including goal tools when enabled and their extension is installed. Supervisor payload, tool-call, and Agent-routing restrictions do not apply; delegation remains preferred, and model and task status and restoration remain. Independently restricted or hidden tools are not enabled, and explicit configurations and other providers remain in effect.
- Add optional `leadThinkingLevels` for configured lead aliases, applying the selected Pi thinking level to session and one-task supervision and restored sessions.
- Use `instructionsFile` for additional strict guidance and `fullInstructionsFile` for additional full guidance.
- A valid configured `toolMode` is authoritative on every restore (`/reload`, resume, fork, tree). Saved strict or legacy (no `toolMode`) sessions migrate to full when the configuration says full; saved full sessions tighten to strict when it says strict. One notice is shown on migration. Tool recovery is conservative and may not restore the exact loadout, especially on reload in SDK hosts or unsupported CLI versions.
- A missing or invalid configuration never widens access: strict stays strict, and a saved full session falls back to coordination-only tools. Recover with `/supervisor off`.
- `/supervisor on` while supervision is already active now switches to the configured mode instead of doing nothing.
- `/supervisor status` and the status bar always show `STRICT` or `FULL`.

## [0.1.0]

- Add session and one-task supervisor modes for coordinating Pi subagents.
- Add optional lead aliases, role routing, resume pins, escalation checks, and instruction and planning files.

---
status: accepted
---

# Single-owner Chat with explicit delegation and Quote Chips

Within a single Chat, `@agent` dispatches a background Delegation Run rather than switching the Chat's owner or running a multi-agent group chat. Leading `@` mentions select either a new Delegated Session or an existing Delegated Session scoped to the current Chat (rendered as an inline pill, while mid-message `@` stays file autocomplete, max one target agent per message, supporting same-provider delegation). Context transfer in both directions is strictly explicit via Quote Chips — delegations send only the composed prompt unless the user attaches a Primary Agent reply, and completed Delegation Runs never auto-inject or auto-trigger the Primary Agent unless the user clicks to quote the result back.

## Considered Options

- **Turn-based agent handoff** — `@codex` switches the active agent of the Chat; rejected because it blurs model/thinking/footer ownership and makes mixed-provider histories harder to reason about.
- **Concurrent group chat** — multiple agents share one conversation stream and reply freely; rejected due to high UX and state complexity.
- **Automatic context forwarding / auto-report return turns** — automatically attaching the last Primary Agent reply or triggering a Primary Agent review turn on completion; rejected to prevent silent token spend, context pollution on unrelated quick tasks, and because `herdr-chat-host` has no silent context-injection op.

## Consequences

- The Primary Agent permanently owns the composer, footer controls (model, thinking, permission, usage), and default Enter/Stop behavior; newly created Delegated Sessions inherit their provider's defaults and can be tuned via the existing Peek dialog.
- Background Delegation Runs do not block the parent Chat; each run appears chronologically as its own compact card at the bottom of the timeline, surfaces inline Allow/Deny controls when blocked on approval, and escalates full logs/complex prompts to Peek or a promoted Chat tab.

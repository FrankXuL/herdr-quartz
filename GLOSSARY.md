# Herdr Quartz

A multi-project workbench layout and native agent chat experience for Herdr, supporting a primary conversation alongside background delegations to other agents.

## Language

**Chat**:
A conversation workspace owned by a single Primary Agent, containing its chronological timeline and any Delegation Runs dispatched from it.
_Avoid_: Thread, Room, Channel

**Primary Agent**:
The single agent provider that owns a Chat, its default conversation turns, and its active workspace controls.
_Avoid_: Main agent, Host agent, Default agent

**Delegated Session**:
A background agent conversation created by and scoped to a specific Chat (for example `codex #1`), capable of handling multiple Delegation Runs and optionally being promoted into an independent Chat.
_Avoid_: Sub-session, Worker chat, Child tab

**Delegation Run**:
A single task turn dispatched from a Chat via `@agent` to either a new or an existing Delegated Session, recorded chronologically as its own entry in the parent Chat's timeline.
_Avoid_: Subtask, Dispatch, Delegation card

**Quote Chip**:
An explicit context reference attached to an outgoing message so a Primary Agent reply can be handed to a Delegation Run, or a Delegation Run's result can be brought back to the Primary Agent.
_Avoid_: Context attachment, Reference pill, Handoff block

# Delegation E2E checklist (macOS, Herdr)

Manual verification for the delegation feature set of Spec #1: `@agent` dispatch,
continuations, Quote Chips both ways, inline approvals + sidebar/badge bubbling,
Peek tuning, Open as Tab detachment, and — issue #6 — sidecar restoration across
tab closes and Herdr restarts, `/new` and `/resume` scope isolation.

Run the automated half first:

```sh
node --test tests/*.test.mjs        # 0 fail, 0 skip
git diff -- runtime/herdr-chat/host/main.js   # must be empty (ADR-0001)
```

Then, with `herdr-app do layout.switch '{"name":"quartz"}'`, two installed
agents (`codex`, `claude`, …), and at least one project open:

## 1. Dispatch and continuation

1. In a Chat, type `@codex make a build plan` → Enter. A Delegation Run card
   appears under the turn, status Starting → Working.
2. While it runs, `@codex #1 summarize the plan so far` → Enter. The second run
   reuses the warm session: no second terminal appears (Agents view, `hc ps`).
3. Alt+Enter the same target: the run is queued (`mode: followUp`) and starts
   only after the current turn.

## 2. Quote Chips, both directions

1. Hover a Primary Agent reply → Quote → the reply becomes a chip in the
   composer; send it with a `@codex` pill → the run card shows a compact chip
   that expands to the quoted text.
2. When the run completes, click **Quote back** → a `Delegation Run · codex #1`
   chip lands in the composer. Send it to the Primary Agent → the user bubble
   shows the chip, not raw serialized text.
3. Confirm the Delegation Run never injects itself: no reply arrives without a
   click (ADR-0002).

## 3. Approvals (inline + bubbling)

1. Ask a delegated agent to run a shell command. The card turns "Needs you" and
   shows Allow / Deny inline → click Allow; the tool runs and the card clears.
2. Before answering, check the sidebar Agents view and the Dock badge: the
   blocked delegated session counts as needing you exactly once.
3. Ask a non-permission question (input/select). The card points at **Answer in
   Peek**; Peek shows the dialog and answering it clears the card.

## 4. Peek tuning and Open as Tab

1. Click a run card's **Peek** → the full multi-run history opens; change the
   model / thinking / permission chips there.
2. Dispatch again to the same `@… #N` → the new run uses the tuned settings.
3. Click **↗ Tab** → the session becomes its own Chat tab, the parent card says
   "in a tab", the session leaves the parent `@` list, and closing the parent
   Chat leaves the tab's host running.

## 5. Restart and reopen (issue #6)

1. Dispatch two runs in one Chat, let them complete, then quit Herdr entirely
   (`hc kill` an orphan host if asked) and relaunch.
2. Reopen the Chat **without touching anything else**: both run cards are back
   in their original positions (after the message they were dispatched from),
   statuses Completed/Failed, no new terminal/agent appears in the sidebar.
   The Delegated Session stays an `@codex #1` target with its old number.
3. Click **Quote back** on a restored card immediately: the chip appears with no
   host start, no "isn't running yet".
4. `@codex #1 continue the plan` → a host starts with `--session <saved native
   file>` (check `hc ps` / the host's argv), the agent remembers its history.
5. Repeat with **Peek** and **↗ Tab** on a cold restored session: both relaunch
   the same saved conversation. A restored session without a saved file shows a
   friendly "no saved conversation to resume yet" instead of starting fresh.
6. Close a restored session card → it leaves `@` and its cards remain.
7. If a run was mid-flight when Herdr was killed: on reopen it shows **Stopped**
   (never stuck on "Working") and its partial result still quotes back.

## 6. `/new` and `/resume` scope isolation

1. In primary session A, dispatch `@codex A-only` and let it complete.
2. `/new` (or `/resume` to another conversation) → the delegation timeline is
   empty; `@` lists no `codex #1` from A.
3. Dispatch `@codex B-only`: it numbers from `codex #1` in B.
4. `/resume` back to A → only A's cards return, with A's ordinals; B's card is
   absent. Peek/Quote back on A's restored card works as in section 5.
5. Promote a session in A, then `/new`, then `/resume` back: the promoted tab
   keeps running throughout the switches; it is never shut down by a scope
   change.
6. Quit and relaunch, then `/resume` A and B in turn: each restores only its own
   cards and `@` targets.

## 7. Corruption tolerance

1. Quit Herdr. Overwrite one manifest under
   `~/.config/herdr-app/data/herdr-chat/delegations/` with `{` (truncated).
2. Relaunch and open that Chat: it works normally with no delegation cards; new
   dispatches persist again and the file is rewritten.

# Rapid-Refill Breaker: Graceful Recovery Design

**Date:** 2026-12-11
**Scope:** `apps/zcode-cli/packages/core/src/runtime` (auto + reactive compaction)
**Status:** Accepted

## Background

Auto/reactive compaction shares a rapid-refill circuit breaker
(`turn-loop-state.ts`): if the context refills within fewer than
`RAPID_REFILL_TOOL_TURN_THRESHOLD` (3) complete tool turns after a compaction,
`consecutiveRapidRefills` increments; at `MAX_CONSECUTIVE_RAPID_REFILLS` (3) the
breaker blocks the next compaction.

The breaker's anti-thrash job is correct and must be preserved: when a large
tool output (e.g. one huge file read) refills the window faster than compaction
shrinks it, compact→overflow→compact would otherwise loop forever, burning
tokens with zero progress.

## Problem

On trip, both the auto path (`turn-loop.ts`) and the reactive path
(`turn-model-step.ts`) `throw createCompactRapidRefillError(...)`. That error is
a `CoreErrorType.ModelContextExceeded`, which `turn.ts` surfaces as a
**turn-fatal `TurnError`**. The user sees a red "execution stopped" notification
and the queue drops into error-paused, even though nothing is actually broken —
the breaker did exactly what it should. The termination is hostile, not the
protection.

## Decision

Keep the breaker's blocking semantics exactly as-is. Change only what happens
**after** a trip: instead of throwing a turn-fatal error, **complete the turn
gracefully**.

On trip the runtime now:

1. Logs the existing `compact.rapid_refill_breaker` warn (unchanged).
2. Sets the turn's final `modelResponse` to a bilingual recovery message that
   names the cause (context refilled faster than compaction could shrink it) and
   the remedy (continue with smaller reads / summarize / start a new session).
3. Completes the `TurnMachine` as `success`, marks the active turn
   non-steerable, falls back any pending inline guides to the queue, and breaks
   the loop — so `turn.ts` emits `TurnComplete(resultType:"success")` instead of
   `TurnError`.
4. Clears `compactTracking`, resetting the rapid-refill streak, so the next turn
   begins with a clean slate and a healthy compaction.

## Why not "keep the same turn generating"

At trip time the context is genuinely full. Issuing another model request in the
same turn would re-overflow immediately — that is precisely the thrash the
breaker exists to stop. So "recoverable" cannot mean "keep looping in-turn." The
honest recoverable contract is a **graceful, non-fatal stop with an actionable
message and a clean next-turn slate**. The task is resumable (next user turn /
queued input proceeds normally); nothing is corrupted; no red error.

## Invariants preserved

- The breaker still blocks the compaction that would have run; it does not
  disable compaction or the breaker.
- `MAX_CONSECUTIVE_RAPID_REFILLS` / `RAPID_REFILL_TOOL_TURN_THRESHOLD` are
  unchanged; no new config surface.
- A trip never produces a `CompactBoundary` or `CompactFailed` event (unchanged).
- The turn ends in a single terminal event: `TurnComplete(success)` with the
  recovery message, never `TurnError`.

## Spec case updates (`docs/conversation-session-case-catalog.md`)

- **RC04** expected result changes from "return `model_context_exceeded` …
  `compact_rapid_refill_breaker`" to "gracefully complete the turn with the
  rapid-refill recovery message and reset the streak."
- New case **RC07**: after a graceful breaker trip, the next turn starts with
  cleared `compactTracking` (streak 0), so a healthy compaction is permitted.

## Files

- `runtime/methods/turn-loop-state.ts`: add `buildRapidRefillRecoveryMessage` and
  `finalizeTurnAfterRapidRefillBreaker`.
- `runtime/methods/turn-loop.ts`: auto path calls the finalizer instead of throw.
- `runtime/methods/turn-model-step.ts`: reactive path calls the finalizer.
- `tests/runtime-compact.test.ts`: the two breaker tests now assert graceful
  `TurnComplete`; add a next-turn clean-slate assertion (RC07).

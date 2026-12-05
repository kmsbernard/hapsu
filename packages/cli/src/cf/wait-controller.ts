/**
 * Pure, timer-injectable wait controller for background auto-polling with keyboard shortcuts.
 *
 * Shared by both production TTY (`createClackUi`) and test/fallback drivers (`createPromptUi`)
 * so polling cadence, in-flight locking, abort propagation, paste/escape-sequence filtering,
 * and HTTP 429 rate-limit backoff are all unit-tested deterministically.
 */

export type WaitProbeResult =
  | { readonly ok: true; readonly detail?: string }
  | {
      readonly ok: false;
      readonly rateLimited?: boolean;
      readonly retryAfterMs?: number;
      readonly detail?: string;
    };

export type WaitOutcome =
  | { readonly kind: "resolved"; readonly detail?: string }
  | { readonly kind: "menu" }
  | { readonly kind: "detached" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timeout" };

export type WaitKeyAction = "check" | "menu" | "detach" | "cancel" | "ignore";

/** Node's max signed 32-bit `setTimeout` delay (~24.8 days); prevents 32-bit overflow to 1 ms. */
export const MAX_WAIT_TIMEOUT_MS = 2_147_483_647;

/**
 * Classifies one raw stdin chunk while waiting in raw mode.
 *
 * Security / UX guard (P0-5): Any multi-byte chunk (a pasted token or burst) or ANSI escape
 * sequence (`\x1b...`, arrow keys, function keys) is ignored so accidentally pasting a token
 * during a wait screen can NEVER trigger the `m` menu or drive subsequent Clack prompts.
 */
export function classifyRawKeyChunk(
  chunk: string | Buffer,
  options: { readonly allowDetach?: boolean } = {},
): WaitKeyAction {
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  if (text.length !== 1) return "ignore";
  if (text === "\x03") return "cancel";
  if (text === "\r" || text === "\n") return "check";
  if (text === "m" || text === "M") return "menu";
  if (options.allowDetach && (text === "d" || text === "D")) return "detach";
  return "ignore";
}

export interface WaitTimerDeps {
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly now?: () => number;
}

export interface WaitControllerOptions extends WaitTimerDeps {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  /** Rate-limit pause duration when a probe signals `rateLimited` without `retryAfterMs`. */
  readonly rateLimitBackoffMs?: number;
  /** When true, Ctrl+C resolves `{ kind: "detached" }` instead of `{ kind: "cancelled" }`. */
  readonly cancelAsDetach?: boolean;
  readonly probe: (signal: AbortSignal) => Promise<WaitProbeResult>;
  /** Registers a key-action callback and returns an unsubscribe function. */
  readonly subscribeKey?: (onKey: (action: WaitKeyAction) => void) => () => void;
  /** Optional status callback (live progress detail or rate-limit pause notice). */
  readonly onStatus?: (message: string) => void;
}

/**
 * Runs a non-overlapping poll loop with an in-flight lock:
 * - Fires an immediate probe on start, then waits `intervalMs` after each probe settles.
 * - Pressing Enter (`"check"`) cancels any pending poll delay and runs a probe immediately,
 *   or coalesces with a currently running probe (never overlaps two probes).
 * - Pressing `m` (`"menu"`), Ctrl+C (`"cancel"`), or hitting `timeoutMs` aborts any in-flight
 *   probe, clears all timers, unsubscribes keys, and settles exactly once.
 */
export function runWaitController(options: WaitControllerOptions): Promise<WaitOutcome> {
  const intervalMs = Math.max(50, options.intervalMs ?? 4_000);
  const rawTimeout = Number.isFinite(options.timeoutMs) ? (options.timeoutMs as number) : 900_000;
  const timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(1_000, rawTimeout));
  const rateLimitBackoffMs = Math.max(intervalMs, options.rateLimitBackoffMs ?? 10_000);
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const now = options.now ?? Date.now;

  return new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let inFlight = false;
    let rateLimitUntilMs = 0;
    let hadTransientStatus = false;
    let pollTimer: unknown;
    let timeoutTimer: unknown;
    let activeAbort: AbortController | undefined;
    let unsubscribeKey: (() => void) | undefined;

    const clearPollTimer = () => {
      if (pollTimer !== undefined) {
        clearTimer(pollTimer);
        pollTimer = undefined;
      }
    };

    const finish = (outcome: WaitOutcome) => {
      if (settled) return;
      settled = true;
      clearPollTimer();
      if (timeoutTimer !== undefined) {
        clearTimer(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = undefined;
      }
      try {
        unsubscribeKey?.();
      } finally {
        unsubscribeKey = undefined;
      }
      resolve(outcome);
    };

    const scheduleNext = (delayMs: number) => {
      if (settled) return;
      clearPollTimer();
      pollTimer = setTimer(() => {
        pollTimer = undefined;
        void runProbe();
      }, delayMs);
    };

    const runProbe = async () => {
      if (settled || inFlight) return;
      inFlight = true;
      clearPollTimer();
      const ac = new AbortController();
      activeAbort = ac;
      try {
        const result = await options.probe(ac.signal);
        if (settled || ac.signal.aborted) return;
        if (result.ok) {
          finish({
            kind: "resolved",
            ...(result.detail !== undefined ? { detail: result.detail } : {}),
          });
          return;
        }
        if (result.rateLimited) {
          const pauseMs = Math.max(result.retryAfterMs ?? rateLimitBackoffMs, intervalMs);
          rateLimitUntilMs = now() + pauseMs;
          hadTransientStatus = true;
          options.onStatus?.(
            `Rate limited by Cloudflare — pausing checks for ${Math.ceil(pauseMs / 1000)}s`,
          );
          scheduleNext(pauseMs);
          return;
        }
        rateLimitUntilMs = 0;
        if (result.detail) {
          hadTransientStatus = false;
          options.onStatus?.(result.detail);
        } else if (hadTransientStatus) {
          hadTransientStatus = false;
          // Empty string signals callers (e.g. createClackUi) to restore the original spinner label.
          options.onStatus?.("");
        }
        scheduleNext(intervalMs);
      } catch {
        // Probe threw (e.g. aborted or transient network error): continue polling unless settled.
        if (!settled && !ac.signal.aborted) {
          scheduleNext(intervalMs);
        }
      } finally {
        if (activeAbort === ac) activeAbort = undefined;
        inFlight = false;
      }
    };

    if (options.subscribeKey) {
      unsubscribeKey = options.subscribeKey((action) => {
        if (settled) return;
        if (action === "cancel") {
          finish(options.cancelAsDetach ? { kind: "detached" } : { kind: "cancelled" });
        } else if (action === "detach") {
          finish({ kind: "detached" });
        } else if (action === "menu") {
          finish({ kind: "menu" });
        } else if (action === "check") {
          // Coalesce if a probe is in flight, and honor any active HTTP 429 rate-limit pause.
          if (!inFlight && now() >= rateLimitUntilMs) void runProbe();
        }
      });
    }

    timeoutTimer = setTimer(() => {
      timeoutTimer = undefined;
      finish({ kind: "timeout" });
    }, timeoutMs);

    void runProbe();
  });
}

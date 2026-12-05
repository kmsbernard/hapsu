/**
 * Terminal UI abstraction for guided `hapsu` commands (init wizard, browser-guided
 * token setup, Custom Domain setup, and future Cloudflare Access steps).
 *
 * Production interactive terminals use `@clack/prompts` for prompts/layout routed through a
 * Writable backed by `io.stderr`, plus a lightweight non-raw-mode rail spinner (using Clack's
 * symbols and timer layout). Not using Clack's built-in spinner avoids `@clack/core`'s `block()`,
 * which puts stdin into raw mode and calls `process.exit(0)` on Ctrl+C (preventing SIGINT
 * propagation to child Wrangler processes and exiting 0 mid-deploy).
 *
 * Pre-render scrubbing runs before strings reach Clack so line wrapping inside `note()` boxes
 * can never split a secret across lines to bypass stream-level redaction.
 */

import { type Readable, Writable } from "node:stream";
import { styleText } from "node:util";
import * as clack from "@clack/prompts";
import type { Io } from "../io.ts";
import { isStderrTty } from "./init-args.ts";
import {
  classifyRawKeyChunk,
  runWaitController,
  type WaitOutcome,
  type WaitProbeResult,
} from "./wait-controller.ts";

export type { WaitOutcome, WaitProbeResult };

/** Thrown when the operator cancels an interactive prompt (e.g. Ctrl+C). */
export class CancelledError extends Error {
  override name = "CancelledError";

  constructor(message = "Setup cancelled.") {
    super(message);
  }
}

export interface SelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

export interface TextPromptOptions {
  readonly message: string;
  readonly placeholder?: string;
  readonly defaultValue?: string;
  readonly validate?: (value: string) => string | undefined;
}

export interface SelectPromptOptions<T extends string> {
  readonly message: string;
  readonly options: readonly SelectOption<T>[];
  readonly initialValue?: T;
}

export interface ConfirmPromptOptions {
  readonly message: string;
  readonly initialValue?: boolean;
}

export interface PasswordPromptOptions {
  readonly message: string;
  readonly validate?: (value: string) => string | undefined;
}

export interface SpinnerHandle {
  /** Updates the active spinner label in place (no-op once settled). */
  message?(text: string): void;
  stop(text?: string): void;
  error(text?: string): void;
  cancel(text?: string): void;
}

export interface UiOptions {
  /** Pre-render secret scrubber applied before Clack wraps lines or draws boxes. */
  readonly scrub?: (text: string) => string;
  /** Input stream override for tests exercising `@clack/prompts`. Default: `process.stdin`. */
  readonly input?: Readable;
  /** Override terminal column width (tests). Default: `process.stderr.columns ?? 80`. */
  readonly columns?: number;
}

export interface WaitForConditionOptions {
  /** Spinner label (kept concise; key hints are rendered on a static line above the spinner). */
  readonly message: string;
  /** Optional success label when the probe resolves. */
  readonly resolvedMessage?: (detail?: string) => string;
  /** Optional dim hint line printed above the spinner instead of the default key hints. */
  readonly hintLine?: string;
  /** Enable `d` key to detach cleanly (`{ kind: "detached" }`). */
  readonly allowDetach?: boolean;
  /** Treat Ctrl+C as a clean detach (`{ kind: "detached" }`) rather than throwing `CancelledError`. */
  readonly cancelAsDetach?: boolean;
  /** Spinner label printed when detaching cleanly. */
  readonly detachedMessage?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly probe: (signal: AbortSignal) => Promise<WaitProbeResult>;
  /** Optional status callback invoked whenever live progress detail or rate-limit notice arrives. */
  readonly onStatus?: (message: string) => void;
  /**
   * Optional interrupt callback invoked on Ctrl+C after synchronously restoring the terminal
   * (used inside `runInit` so the credential-saving interrupt handler runs cleanly on all platforms,
   * including Windows, without racing `CancelledError`). When omitted (and `cancelAsDetach` is
   * false), throws `CancelledError`.
   */
  readonly onInterrupt?: () => void;
  /** Registers the active spinner handle for SIGTERM/SIGHUP cursor cleanup. */
  readonly onSpinner?: (spin: SpinnerHandle | undefined) => void;
}

export interface WizardUi {
  intro(title: string): void;
  outro(message: string): void;
  cancel(message: string): void;
  note(body: string, title?: string): void;
  /** Prints an unwrapped bare URL on its own line (outside Clack boxes) so copy/click stays intact. */
  link(url: string): void;
  info(message: string): void;
  success(message: string): void;
  step(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  spinner(initialMessage: string): SpinnerHandle;
  text(options: TextPromptOptions): Promise<string>;
  select<T extends string>(options: SelectPromptOptions<T>): Promise<T>;
  confirm(options: ConfirmPromptOptions): Promise<boolean>;
  /**
   * Secret input for pasting tokens in guided mode.
   * `createClackUi` masks characters without echo; `createPromptUi` is the non-TTY test driver.
   */
  password(options: PasswordPromptOptions): Promise<string>;
  /**
   * Polls a read-only condition in the background while allowing Enter (check now), `m` (menu),
   * and Ctrl+C (cancel / SIGINT), safely ignoring pasted text and escape sequences.
   */
  waitForCondition(options: WaitForConditionOptions): Promise<WaitOutcome>;
}

/**
 * Runs an async action under a spinner, guaranteeing the spinner stops on both success and
 * thrown exceptions so its timer never keeps the event loop alive.
 */
export async function withSpinner<T>(
  ui: WizardUi,
  label: string,
  fn: (spin: SpinnerHandle) => Promise<T>,
  options: {
    readonly onSuccess?: (value: T) => string;
    readonly onError?: (err: unknown) => string;
  } = {},
): Promise<T> {
  const spin = ui.spinner(label);
  let settled = false;
  const wrapped: SpinnerHandle = {
    message(text) {
      if (!settled) spin.message?.(text);
    },
    stop(text) {
      settled = true;
      spin.stop(text);
    },
    error(text) {
      settled = true;
      spin.error(text);
    },
    cancel(text) {
      settled = true;
      spin.cancel(text);
    },
  };
  try {
    const result = await fn(wrapped);
    if (!settled) {
      spin.stop(options.onSuccess ? options.onSuccess(result) : label);
    }
    return result;
  } catch (err) {
    if (!settled) {
      spin.error(options.onError ? options.onError(err) : `${label} failed`);
    }
    throw err;
  }
}

/**
 * True when ANSI colors should be emitted for stderr.
 * Decided per-stream (stderr) rather than ambient `process.stdout` so piping stdout
 * (`hapsu init | tee log`) preserves stderr color, while `NO_COLOR` / `TERM=dumb` disable it.
 */
export function useColor(io: Io): boolean {
  if (io.env.NO_COLOR !== undefined && io.env.NO_COLOR !== "") return false;
  if (io.env.FORCE_COLOR !== undefined && io.env.FORCE_COLOR !== "") {
    return io.env.FORCE_COLOR !== "0";
  }
  if (io.env.TERM === "dumb") return false;
  return isStderrTty(io);
}

/** Style helper that respects `useColor(io)` and bypasses `styleText`'s `process.stdout` sniffing. */
export function paint(io: Io, format: Parameters<typeof styleText>[0], text: string): string {
  return useColor(io) ? styleText(format, text, { validateStream: false }) : text;
}

/**
 * Columns the rail spinner adds around a message: frame + two spaces in front, timer `[59m 59s]`
 * behind, and a 2-column safety margin for wide glyphs so the animating line never wraps.
 */
const SPINNER_CHROME_COLUMNS = 3 + 1 + 9 + 2;

/** Trims a single-line spinner message so the decorated row always fits within `columns`. */
export function fitSpinnerLine(message: string, columns: number | undefined): string {
  const singleLine = message.replace(/\s+/g, " ").trim();
  const room = Math.max((columns ?? 80) - SPINNER_CHROME_COLUMNS, 8);
  const glyphs = Array.from(singleLine);
  if (glyphs.length <= room) return singleLine;
  return `${glyphs.slice(0, Math.max(room - 1, 1)).join("")}…`;
}

function formatTimer(elapsedMs: number): string {
  const totalSec = Math.floor(elapsedMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `[${mins}m ${secs}s]` : `[${secs}s]`;
}

/**
 * Writable adapter that forwards Clack output through `io.stderr` (keeping `Redactor` intact)
 * while exposing stderr's TTY geometry so Clack renders boxes and prompts accurately.
 */
function stderrWritable(
  io: Io,
  columnsOverride?: number,
): Writable & { isTTY: boolean; columns: number } {
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      io.stderr(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      callback();
    },
  });
  Object.defineProperties(stream, {
    isTTY: { get: () => isStderrTty(io) },
    columns: { get: () => columnsOverride ?? process.stderr.columns ?? 80 },
    rows: { get: () => process.stderr.rows ?? 24 },
  });
  return stream as Writable & { isTTY: boolean; columns: number };
}

/**
 * Lightweight rail spinner matching Clack's visuals without calling `@clack/core`'s `block()`.
 * Never puts stdin into raw mode, so Ctrl+C sends a real OS SIGINT to the process group
 * (reaching both our cleanup handler and any child Wrangler process) and Escape is ignored.
 */
function createRailSpinner(
  io: Io,
  output: Writable & { isTTY: boolean; columns: number },
  scrub: (text: string) => string,
  initialMessage: string,
): SpinnerHandle {
  const frames = clack.unicode ? ["◒", "◐", "◓", "◑"] : ["•", "o", "O", "0"];
  const delay = clack.unicode ? 80 : 120;
  const bar = paint(io, "gray", clack.S_BAR);
  const startedAt = io.now().getTime();
  let label = scrub(initialMessage).replace(/\.+$/, "");
  let frameIndex = 0;
  let active = true;
  let renderedFrame = false;

  const drawFrame = () => {
    if (!active) return;
    const frame = paint(io, "magenta", frames[frameIndex % frames.length] as string);
    frameIndex += 1;
    const text = fitSpinnerLine(label, output.columns);
    const timer = paint(io, "dim", formatTimer(Math.max(0, io.now().getTime() - startedAt)));
    if (renderedFrame) {
      output.write(`\r\x1b[2K${frame}  ${text} ${timer}`);
    } else {
      renderedFrame = true;
      output.write(`${bar}\n\x1b[?25l${frame}  ${text} ${timer}`);
    }
  };

  let timerHandle: ReturnType<typeof setInterval> | undefined;
  const restoreCursorOnExit = () => {
    if (renderedFrame) output.write("\x1b[?25h");
  };
  const onSigint = () => {
    if (!active) return;
    settle(paint(io, "yellow", clack.S_STEP_CANCEL), "Interrupted");
    if (process.listenerCount("SIGINT") === 0) {
      process.exit(130);
    }
  };

  if (output.isTTY) {
    drawFrame();
    timerHandle = setInterval(drawFrame, delay);
    process.once("exit", restoreCursorOnExit);
    process.once("SIGINT", onSigint);
  } else {
    output.write(`${bar}\n${paint(io, "magenta", clack.S_STEP_ACTIVE)}  ${label}\n`);
  }

  const settle = (symbol: string, finalMessage?: string) => {
    if (!active) return;
    active = false;
    if (timerHandle !== undefined) {
      clearInterval(timerHandle);
      timerHandle = undefined;
    }
    process.removeListener("exit", restoreCursorOnExit);
    process.removeListener("SIGINT", onSigint);
    const text = scrub(finalMessage ?? label);
    if (output.isTTY && renderedFrame) {
      output.write(`\r\x1b[2K${symbol}  ${text}\x1b[?25h\n`);
    } else {
      output.write(`${symbol}  ${text}\n`);
    }
  };

  return {
    message(text) {
      if (!active) return;
      const next = scrub(text).replace(/\.+$/, "");
      if (next === label) return;
      label = next;
      if (output.isTTY) {
        drawFrame();
      } else {
        output.write(`${paint(io, "magenta", clack.S_STEP_ACTIVE)}  ${label}\n`);
      }
    },
    stop(text) {
      settle(paint(io, "green", clack.S_STEP_SUBMIT), text);
    },
    error(text) {
      settle(paint(io, "red", clack.S_STEP_ERROR), text);
    },
    cancel(text) {
      settle(paint(io, "yellow", clack.S_STEP_CANCEL), text);
    },
  };
}

function unwrapOrCancel<T>(value: T): Exclude<T, symbol> {
  if (clack.isCancel(value)) {
    throw new CancelledError();
  }
  return value as Exclude<T, symbol>;
}

/** Production interactive UI backed by `@clack/prompts` + non-raw-mode rail spinner. */
export function createClackUi(io: Io, options: UiOptions = {}): WizardUi {
  const scrub = options.scrub ?? ((s: string) => s);
  const output = stderrWritable(io, options.columns);
  const common = { output };
  const promptCommon = { input: options.input ?? process.stdin, output };

  return {
    intro(title) {
      clack.intro(paint(io, ["bgCyan", "black"], ` ${scrub(title)} `), common);
    },
    outro(message) {
      clack.outro(paint(io, "green", scrub(message)), common);
    },
    cancel(message) {
      clack.cancel(scrub(message), common);
    },
    note(body, title) {
      clack.note(scrub(body), title !== undefined ? scrub(title) : undefined, common);
    },
    link(url) {
      clack.log.message(scrub(url), { ...common, withGuide: false, spacing: 0 });
    },
    info(message) {
      clack.log.info(scrub(message), common);
    },
    success(message) {
      clack.log.success(scrub(message), common);
    },
    step(message) {
      clack.log.step(scrub(message), common);
    },
    warn(message) {
      clack.log.warn(scrub(message), common);
    },
    error(message) {
      clack.log.error(scrub(message), common);
    },
    spinner(initialMessage) {
      return createRailSpinner(io, output, scrub, initialMessage);
    },
    async text(opts) {
      const result = await clack.text({
        ...promptCommon,
        message: scrub(opts.message),
        ...(opts.placeholder !== undefined ? { placeholder: scrub(opts.placeholder) } : {}),
        ...(opts.defaultValue !== undefined ? { defaultValue: opts.defaultValue } : {}),
        ...(opts.validate
          ? {
              validate: (v) => {
                const candidate =
                  (v ?? "") === "" && opts.defaultValue !== undefined
                    ? opts.defaultValue
                    : (v ?? "");
                return opts.validate?.(candidate);
              },
            }
          : {}),
      });
      return unwrapOrCancel(result);
    },
    async select<T extends string>(opts: SelectPromptOptions<T>): Promise<T> {
      const result = await clack.select<T>({
        ...promptCommon,
        message: scrub(opts.message),
        options: opts.options.map((o) => ({
          value: o.value,
          label: scrub(o.label),
          ...(o.hint !== undefined ? { hint: scrub(o.hint) } : {}),
        })) as clack.Option<T>[],
        ...(opts.initialValue !== undefined ? { initialValue: opts.initialValue } : {}),
      });
      return unwrapOrCancel(result);
    },
    async confirm(opts) {
      const result = await clack.confirm({
        ...promptCommon,
        message: scrub(opts.message),
        ...(opts.initialValue !== undefined ? { initialValue: opts.initialValue } : {}),
      });
      return unwrapOrCancel(result);
    },
    async password(opts) {
      const result = await clack.password({
        ...promptCommon,
        message: scrub(opts.message),
        clearOnError: true,
        ...(opts.validate ? { validate: (v) => opts.validate?.(v ?? "") } : {}),
      });
      return unwrapOrCancel(result);
    },
    async waitForCondition(opts) {
      const intervalSec = Math.max(1, Math.round((opts.intervalMs ?? 4_000) / 1000));
      const defaultHint = opts.allowDetach
        ? `Auto-checking every ${intervalSec}s · Enter: refresh · d / Ctrl+C: detach · m: menu`
        : `Auto-checking every ${intervalSec}s · Enter: check now · m: menu · Ctrl+C: stop`;
      // Print key hints on a static line above the spinner so `fitSpinnerLine` never truncates them.
      clack.log.info(paint(io, "dim", scrub(opts.hintLine ?? defaultHint)), common);
      const input = options.input ?? process.stdin;
      const rawStream = input as Readable & {
        isTTY?: boolean;
        isRaw?: boolean;
        setRawMode?: (mode: boolean) => void;
      };
      const supportsRaw = rawStream.isTTY === true && typeof rawStream.setRawMode === "function";
      const prevRaw = supportsRaw ? rawStream.isRaw === true : false;
      const spin = createRailSpinner(io, output, scrub, opts.message);
      opts.onSpinner?.(spin);

      let cleaned = false;
      let dataListener: ((chunk: Buffer | string) => void) | undefined;
      let sigcontListener: (() => void) | undefined;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (dataListener) {
          input.removeListener("data", dataListener);
          dataListener = undefined;
        }
        if (sigcontListener) {
          process.removeListener("SIGCONT", sigcontListener);
          sigcontListener = undefined;
        }
        process.removeListener("exit", cleanup);
        if (supportsRaw && typeof rawStream.setRawMode === "function") {
          try {
            rawStream.setRawMode(prevRaw);
          } catch {
            // Stream may already be closed during process exit.
          }
        }
        // Drain buffered input so residual bytes cannot drive the next Clack prompt (P0-5).
        try {
          while (input.read() !== null) {
            // discard buffered bytes
          }
        } catch {
          // ignore non-readable states
        }
        input.pause();
        opts.onSpinner?.(undefined);
      };

      let outcome: WaitOutcome;
      try {
        outcome = await runWaitController({
          ...(opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.cancelAsDetach ? { cancelAsDetach: true } : {}),
          probe: opts.probe,
          onStatus: (msg) => {
            spin.message?.(msg || opts.message);
            if (msg) opts.onStatus?.(msg);
          },
          subscribeKey: (onKey) => {
            process.once("exit", cleanup);
            if (supportsRaw) {
              rawStream.setRawMode?.(true);
              input.resume();
              dataListener = (chunk: Buffer | string) => {
                onKey(
                  classifyRawKeyChunk(chunk, opts.allowDetach ? { allowDetach: true } : undefined),
                );
              };
              input.on("data", dataListener);
              // After an external Ctrl+Z (`SIGTSTP`) + `fg`, the shell resets terminal mode;
              // exit the wait cleanly into the action menu (POSIX only — SIGCONT is unsupported on Windows).
              if (process.platform !== "win32") {
                sigcontListener = () => onKey("menu");
                process.once("SIGCONT", sigcontListener);
              }
            } else {
              // Non-TTY / plain Readable fallback (e.g. unit tests passing a PassThrough).
              input.resume();
              dataListener = (chunk: Buffer | string) => {
                const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
                if (text.includes("\x03")) {
                  onKey("cancel");
                  return;
                }
                const trimmed = text.trim().toLowerCase();
                if (trimmed === "m" || trimmed === "menu") onKey("menu");
                else if (opts.allowDetach && (trimmed === "d" || trimmed === "detach")) {
                  onKey("detach");
                } else if (text.includes("\r") || text.includes("\n")) onKey("check");
              };
              input.on("data", dataListener);
            }
            return cleanup;
          },
        });
      } catch (err) {
        cleanup();
        spin.error("Wait failed");
        throw err;
      }

      cleanup();
      if (outcome.kind === "resolved") {
        spin.stop(
          opts.resolvedMessage
            ? opts.resolvedMessage(outcome.detail)
            : `${opts.message.replace(/\.+$/, "")}: ready`,
        );
        return outcome;
      }
      if (outcome.kind === "detached") {
        spin.stop(opts.detachedMessage ?? "Detached — still running on Cloudflare");
        return outcome;
      }
      if (outcome.kind === "cancelled") {
        spin.cancel("Interrupted");
        if (opts.onInterrupt) {
          opts.onInterrupt();
          return outcome;
        }
        throw new CancelledError();
      }
      if (outcome.kind === "timeout") {
        spin.cancel("Still waiting — opening menu");
        return outcome;
      }
      spin.cancel("Paused — opening menu");
      return outcome;
    },
  };
}

/** Sentinel answer tests can pass via `io.prompt` to simulate Ctrl+C cancellation. */
export const CANCEL_ANSWER = "\x03";

/**
 * Pure `Io`-backed prompt UI (uses `io.stderr` + `io.prompt`, never touches `process.stdin`).
 * Used in unit tests and as the non-TTY fallback when a caller drives `WizardUi` directly.
 */
export function createPromptUi(io: Io, options: UiOptions = {}): WizardUi {
  const scrub = options.scrub ?? ((s: string) => s);
  const write = (line: string) => io.stderr(`${scrub(line)}\n`);

  return {
    intro(title) {
      write(`\n${title}`);
    },
    outro(message) {
      write(`\n${message}`);
    },
    cancel(message) {
      write(message);
    },
    note(body, title) {
      if (title) write(`\n${title}:`);
      for (const line of body.split("\n")) write(`  ${line}`);
    },
    link(url) {
      write(url);
    },
    info(message) {
      write(message);
    },
    success(message) {
      write(`ok  ${message}`);
    },
    step(message) {
      write(`-   ${message}`);
    },
    warn(message) {
      write(`warning: ${message}`);
    },
    error(message) {
      write(`error: ${message}`);
    },
    spinner(initialMessage) {
      write(initialMessage);
      let settled = false;
      let last = initialMessage;
      return {
        message: (text) => {
          if (settled || text === last) return;
          last = text;
          write(text);
        },
        stop: (text) => {
          if (settled) return;
          settled = true;
          if (text) write(`ok  ${text}`);
        },
        error: (text) => {
          if (settled) return;
          settled = true;
          if (text) write(`FAIL ${text}`);
        },
        cancel: (text) => {
          if (settled) return;
          settled = true;
          if (text) write(text);
        },
      };
    },
    async text(opts) {
      for (;;) {
        const suffix = opts.defaultValue !== undefined ? ` [${opts.defaultValue}]` : "";
        const raw = await io.prompt(`${scrub(opts.message)}${suffix}: `);
        if (raw === CANCEL_ANSWER) throw new CancelledError();
        const value = raw === "" && opts.defaultValue !== undefined ? opts.defaultValue : raw;
        const err = opts.validate?.(value);
        if (err) {
          write(`invalid: ${err}`);
          continue;
        }
        return value;
      }
    },
    async select<T extends string>(opts: SelectPromptOptions<T>): Promise<T> {
      const defaultIdx = Math.max(
        0,
        opts.options.findIndex((o) => o.value === opts.initialValue),
      );
      const defaultOpt = opts.options[defaultIdx];
      if (!defaultOpt) throw new Error("select requires at least one option");
      const list = opts.options
        .map((o, i) => `  ${i + 1}) ${o.label}${o.hint ? ` (${o.hint})` : ""}`)
        .join("\n");
      write(`${opts.message}\n${list}`);
      // Display default by 1-based number + label (never raw value, which may be an account ID).
      const defaultHint = `${defaultIdx + 1}`;
      for (;;) {
        const raw = await io.prompt(`${scrub(opts.message)} [${defaultHint}]: `);
        if (raw === CANCEL_ANSWER) throw new CancelledError();
        const trimmed = raw.trim();
        if (trimmed === "") return defaultOpt.value;
        const idx = Number(trimmed);
        if (Number.isInteger(idx) && idx >= 1 && idx <= opts.options.length) {
          return (opts.options[idx - 1] as SelectOption<T>).value;
        }
        const byValue = opts.options.find((o) => o.value === trimmed);
        if (byValue) return byValue.value;
        write(`invalid: choose a number from 1 to ${opts.options.length}`);
      }
    },
    async confirm(opts) {
      const def = opts.initialValue ?? true;
      const hint = def ? "Y/n" : "y/N";
      for (;;) {
        const raw = await io.prompt(`${scrub(opts.message)} (${hint}): `);
        if (raw === CANCEL_ANSWER) throw new CancelledError();
        const trimmed = raw.trim().toLowerCase();
        if (trimmed === "") return def;
        if (trimmed === "y" || trimmed === "yes") return true;
        if (trimmed === "n" || trimmed === "no") return false;
        write("invalid: answer y or n");
      }
    },
    async password(opts) {
      for (;;) {
        const raw = await io.prompt(`${scrub(opts.message)}: `);
        if (raw === CANCEL_ANSWER) throw new CancelledError();
        const err = opts.validate?.(raw);
        if (err) {
          write(`invalid: ${err}`);
          continue;
        }
        return raw;
      }
    },
    async waitForCondition(opts) {
      const MAX_PROMPT_TICKS = 50;
      write(opts.message);
      let lastDetail: string | undefined;
      for (let tick = 0; tick < MAX_PROMPT_TICKS; tick++) {
        const ac = new AbortController();
        const res: WaitProbeResult = await opts
          .probe(ac.signal)
          .catch(() => ({ ok: false as const }));
        if (res.ok) {
          const doneMsg = opts.resolvedMessage
            ? opts.resolvedMessage(res.detail)
            : `${opts.message.replace(/\.+$/, "")}: ready`;
          write(`ok  ${doneMsg}`);
          return {
            kind: "resolved",
            ...(res.detail !== undefined ? { detail: res.detail } : {}),
          };
        }
        if (res.detail && res.detail !== lastDetail) {
          lastDetail = res.detail;
          write(res.detail);
          opts.onStatus?.(res.detail);
        }
        const promptLabel = opts.allowDetach
          ? "Waiting (Enter: refresh, d: detach, m: menu): "
          : "Waiting (Enter: check now, m: menu): ";
        const raw = await io.prompt(promptLabel);
        if (raw === CANCEL_ANSWER) {
          if (opts.cancelAsDetach) return { kind: "detached" };
          throw new CancelledError();
        }
        const trimmed = raw.trim().toLowerCase();
        if (trimmed === "m" || trimmed === "menu") return { kind: "menu" };
        if (opts.allowDetach && (trimmed === "d" || trimmed === "detach")) {
          return { kind: "detached" };
        }
      }
      return { kind: "timeout" };
    },
  };
}

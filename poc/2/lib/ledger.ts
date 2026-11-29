/**
 * The ledger: one append-only JSON-lines file per run, `ledger.jsonl`.
 *
 * It is the generator's checkpoint and the verifier's ground truth. A request's `req` and `att`
 * records are written and fsynced before its bytes go out, and its `res` record is fsynced before
 * the generator treats the request as acknowledged or schedules a retry. A restarted generator
 * replays the file (state.ts) and continues: unanswered attempts are retried, the seq counters
 * continue, the rate schedule resumes without catching up for the downtime.
 *
 * A crash can leave a torn last line; `readLedger` ignores a final line that does not parse and
 * the next append starts on a fresh line.
 */

import {
  closeSync,
  existsSync,
  fdatasyncSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import type { LedgerRecord } from "./types.ts";

export class Ledger {
  private fd: number;
  private pending: string[] = [];

  constructor(readonly path: string) {
    const torn = existsSync(path) && statSync(path).size > 0 && !endsWithNewline(path);
    this.fd = openSync(path, "a");
    if (torn) writeSync(this.fd, "\n");
  }

  /** Appends and fsyncs one record. */
  append(record: LedgerRecord): void {
    this.pending.push(JSON.stringify(record));
    this.flush();
  }

  /** Queues a record; it is written on the next `append` or `flush`. */
  queue(record: LedgerRecord): void {
    this.pending.push(JSON.stringify(record));
  }

  flush(): void {
    if (this.pending.length === 0) return;
    const text = `${this.pending.join("\n")}\n`;
    this.pending = [];
    writeSync(this.fd, text);
    fdatasyncSync(this.fd);
  }

  close(): void {
    this.flush();
    closeSync(this.fd);
    this.fd = -1;
  }
}

function endsWithNewline(path: string): boolean {
  const buf = readFileSync(path);
  return buf.length === 0 || buf[buf.length - 1] === 0x0a;
}

export interface ReadResult {
  readonly records: LedgerRecord[];
  /** Lines that did not parse (at most the torn last line in a healthy ledger). */
  readonly badLines: number;
}

export function readLedger(path: string): ReadResult {
  if (!existsSync(path)) return { records: [], badLines: 0 };
  const text = readFileSync(path, "utf8");
  const records: LedgerRecord[] = [];
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      records.push(JSON.parse(line) as LedgerRecord);
    } catch {
      badLines++;
    }
  }
  return { records, badLines };
}

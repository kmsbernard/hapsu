/**
 * Tiny CLI for the recorder's control API.
 *
 *   node --experimental-strip-types harness/recorders/rn/recorder/ctl.ts <command> [...]
 *
 *   status                         current scenario, step, counts, recent requests
 *   list                           scenario IDs with minutes and title
 *   start <scenario-id>            stop the current scenario (saving it) and start this one
 *   next                           run the current scenario's next step (proxy steps only act here)
 *   fail <status|drop> [n|forever] [--retry-after s] [--delay-ms ms] [--body json] [--sdk <id>|both] [--all-routes]
 *                                  answer the next n event uploads (default forever) with a status
 *   recover                        forward everything again
 *   mark <label>                   put a label on the timeline
 *   stop                           stop and save the current scenario
 *
 * HAPSU_RECORDER (default http://127.0.0.1:8787) selects the recorder.
 */

import { isValidDelayMs, MAX_DELAY_MS } from "./scenarios.ts";

const base = (process.env.HAPSU_RECORDER ?? "http://127.0.0.1:8787").replace(/\/$/, "");

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${base}/_rec${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch {
    console.error(`ctl: no recorder at ${base} (start it with recorder/recorder.ts)`);
    process.exit(2);
  }
  const json = (await res.json()) as unknown;
  if (!res.ok) {
    console.error(`ctl: ${res.status} ${JSON.stringify(json)}`);
    process.exit(1);
  }
  return json;
}

interface StatusRun {
  id: string;
  scenario: string;
  title_ko: string | null;
  elapsed_s: number;
  step: number;
  steps_total: number;
  phase: string | null;
  requests: number;
  by_status: Record<string, number>;
  by_sdk: Record<string, { requests: number; failed: number; last_status: number | null }>;
  recent: {
    seq: number;
    sdk: string | null;
    method: string;
    path: string;
    status: number;
    answered_by: string;
    events: number | null;
    attempt: number;
    names: string[];
  }[];
}

function printStatus(s: { session: string; run: StatusRun | null; plan: unknown[] }) {
  console.log(`session ${s.session}`);
  if (s.run === null) {
    console.log("no scenario running");
    return;
  }
  const r = s.run;
  console.log(
    `scenario ${r.scenario} (${r.id})  steps done ${r.step + 1}/${r.steps_total}  phase ${r.phase ?? "-"}  ${r.elapsed_s}s`,
  );
  console.log(`requests ${r.requests}  by status ${JSON.stringify(r.by_status)}`);
  for (const [sdk, c] of Object.entries(r.by_sdk)) {
    console.log(`  ${sdk}: ${c.requests} requests, ${c.failed} failed, last ${c.last_status}`);
  }
  console.log(`plan ${s.plan.length === 0 ? "none (forwarding)" : JSON.stringify(s.plan)}`);
  for (const q of r.recent.slice(0, 10)) {
    console.log(
      `  #${q.seq} ${q.sdk ?? "?"} ${q.method} ${q.path} ${q.events ?? "-"} ev attempt ${q.attempt} → ${q.status} (${q.answered_by}) ${q.names.join(", ")}`,
    );
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2).filter((a) => a !== "--");
  switch (command) {
    case "status":
    case undefined:
      printStatus((await call("GET", "/status")) as Parameters<typeof printStatus>[0]);
      return;
    case "list": {
      const file = (await call("GET", "/scenarios")) as {
        scenarios: { id: string; minutes: number; title_ko: string }[];
      };
      for (const s of file.scenarios)
        console.log(`${s.id.padEnd(22)} ${String(s.minutes).padStart(3)} min  ${s.title_ko}`);
      return;
    }
    case "start":
      if (!args[0]) throw new Error("start <scenario-id>");
      printStatus(
        (await call("POST", "/start", { scenario: args[0] })) as Parameters<typeof printStatus>[0],
      );
      return;
    case "next": {
      const s = (await call("GET", "/status")) as { run: StatusRun | null };
      const index = (s.run?.step ?? -1) + 1;
      const out = (await call("POST", "/step", { index })) as { step: { ko: string } | null };
      console.log(`step ${index + 1}: ${out.step?.ko ?? "(none)"}`);
      return;
    }
    case "fail": {
      const what = args[0];
      if (!what) throw new Error("fail <status|drop> [n|forever]");
      const n = args[1] && !args[1].startsWith("--") ? args[1] : "forever";
      const flag = (name: string) => {
        const i = args.indexOf(name);
        return i === -1 ? undefined : args[i + 1];
      };
      const retryAfter = flag("--retry-after");
      const delayMs = flag("--delay-ms");
      if (delayMs !== undefined) {
        const parsed = Number(delayMs);
        if (delayMs.trim() === "" || !isValidDelayMs(parsed)) {
          throw new Error(`--delay-ms must be a finite number between 0 and ${MAX_DELAY_MS}`);
        }
      }
      const bodyRaw = flag("--body");
      let body: unknown;
      if (bodyRaw !== undefined) {
        try {
          body = JSON.parse(bodyRaw);
        } catch {
          body = bodyRaw;
        }
      }
      await call("POST", "/fail", {
        ...(what === "drop" ? { drop: true } : { status: Number(what) }),
        times: n === "forever" ? -1 : Number(n),
        sdk: flag("--sdk") ?? "both",
        routes: args.includes("--all-routes") ? "all" : "ingest",
        ...(retryAfter !== undefined && { retry_after: Number(retryAfter) }),
        ...(delayMs !== undefined && { delay_ms: Number(delayMs) }),
        ...(bodyRaw !== undefined && { body }),
      });
      console.log(
        `answering ${what} for ${n === "forever" ? "every event upload until `recover`" : `the next ${n} event uploads`}`,
      );
      return;
    }
    case "recover":
      await call("POST", "/recover");
      console.log("forwarding everything to the Worker");
      return;
    case "mark":
      await call("POST", "/mark", { label: args.join(" ") || "mark" });
      console.log("marked");
      return;
    case "stop": {
      const out = (await call("POST", "/stop")) as { stopped: string | null; dir: string | null };
      console.log(out.stopped ? `saved ${out.stopped} → ${out.dir}` : "no scenario was running");
      return;
    }
    default:
      throw new Error(`unknown command ${command}`);
  }
}

main().catch((error: unknown) => {
  console.error(`ctl: ${(error as Error).message}`);
  process.exit(2);
});

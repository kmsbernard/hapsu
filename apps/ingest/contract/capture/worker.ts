import { WorkerEntrypoint } from "cloudflare:workers";

/**
 * Stand-in for a Pipelines stream binding in the live contract harness (contract/run.ts).
 *
 * The local runtime's own Pipelines binding accepts `send()` and discards the records, so the
 * harness binds `EVENTS_STREAM` / `IDENTITY_EDGES_STREAM` to this Worker instead (service
 * binding, JS RPC). Each `send()` writes one `contract.capture` log line holding the records,
 * which the harness reads back through `getLogs()`.
 *
 * Fault injection, by project ID (the records carry `project_id`):
 * - `FAIL_PROJECTS`: every `send()` for that project throws, so `hapsu-ingest` answers 503.
 * - `FAIL_ONCE_PROJECTS`: only the first `send()` for that project throws.
 */
interface CaptureEnv {
  STREAM: string;
  FAIL_PROJECTS?: string;
  FAIL_ONCE_PROJECTS?: string;
}

const failedOnce = new Set<string>();

function list(value: string | undefined): string[] {
  return (value ?? "").split(",").filter((s) => s !== "");
}

export default class Capture extends WorkerEntrypoint<CaptureEnv> {
  async send(records: { project_id?: unknown }[]): Promise<void> {
    const project = String(records[0]?.project_id ?? "");
    if (list(this.env.FAIL_PROJECTS).includes(project)) {
      throw new Error("contract fault: stream unavailable");
    }
    if (list(this.env.FAIL_ONCE_PROJECTS).includes(project) && !failedOnce.has(project)) {
      failedOnce.add(project);
      throw new Error("contract fault: stream unavailable once");
    }
    console.log(JSON.stringify({ msg: "contract.capture", stream: this.env.STREAM, records }));
  }

  override async fetch(): Promise<Response> {
    return new Response("capture stub: RPC only", { status: 404 });
  }
}

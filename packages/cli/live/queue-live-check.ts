// Live check of `hapsu queue-delete-user` against real R2 (C4). Runs the built CLI on a
// disposable stack: queues requests (two of them concurrently, so R2's conditional PUT decides),
// refuses a duplicate, lists, cancels one, dry-runs, then reads queue.json back and runs the
// cleanup job's own loader (gdpr_queue.py) on the exact bytes. Prints no token or account ID.
//
//   set -a; . ./.env; set +a
//   uv run --script harness/tools/provision/provision.py run --task c4 -- \
//     node --experimental-transform-types --no-warnings packages/cli/live/queue-live-check.ts
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseQueue, QUEUE_KEY } from "../src/gdpr/queue.ts";
import { R2Store, r2CredentialsFromToken } from "../src/gdpr/store.ts";

const CLI_DIR = fileURLToPath(new URL("..", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const env = process.env;
const bucket = env.HAPSU_STACK_BUCKET ?? "";
const accountId = env.CF_ACCOUNT_ID ?? "";
const token = env.CF_API_TOKEN ?? "";
if (!bucket || !accountId || !token)
  throw new Error("run under provision.py with CF_API_TOKEN set");

const scrub = (s: string) => s.split(token).join("<token>").split(accountId).join("<account>");
const cliEnv = { ...env, HAPSU_BUCKET: bucket, HAPSU_NO_STORED_AUTH: "1" };
const P = "c4_live";

execFileSync(process.execPath, ["build.mjs"], { cwd: CLI_DIR });

function hapsu(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [`${CLI_DIR}dist/hapsu.js`, "queue-delete-user", ...args],
      { env: cliEnv },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.stderr.on("data", (d) => {
      err += d;
    });
    child.on("close", (code) => resolve({ code: code ?? -1, out: scrub(out), err: scrub(err) }));
  });
}

const results: Record<string, unknown> = {};
let failed = false;
function check(name: string, ok: boolean, detail: unknown = undefined) {
  results[name] = { ok, ...(detail !== undefined ? { detail } : {}) };
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}${detail !== undefined ? ` ${JSON.stringify(detail)}` : ""}`,
  );
  if (!ok) failed = true;
}

const first = await hapsu(["add", "live-user-1", "--project", P, "--yes", "--json"]);
check("create queue.json", first.code === 0, { code: first.code, err: first.err || undefined });
const second = await hapsu(["add", "사용자-2", "--project", P, "--yes", "--json"]);
check("append", second.code === 0);

const parallel = await Promise.all(
  ["race-a", "race-b", "race-c"].map((u) => hapsu(["add", u, "--project", P, "--yes", "--json"])),
);
check(
  "three concurrent writers all succeed",
  parallel.every((r) => r.code === 0),
  {
    attempts: parallel.map((r) => (r.code === 0 ? JSON.parse(r.out).attempts : r.err)),
  },
);

const dup = await hapsu(["add", "live-user-1", "--project", P, "--yes"]);
check("duplicate refused", dup.code === 1 && dup.err.includes("already queued"));

const listed = await hapsu(["list", "--json"]);
const list = JSON.parse(listed.out);
check("list shows 5 pending", listed.code === 0 && list.requests.length === 5, {
  users: list.requests.map((r: { user_id: string }) => r.user_id),
});

const victim = list.requests.find((r: { user_id: string }) => r.user_id === "race-b");
const cancel = await hapsu(["cancel", victim.request_id, "--json"]);
check("cancel pending", cancel.code === 0 && JSON.parse(cancel.out).status === "cancelled");
const again = await hapsu(["cancel", victim.request_id]);
check("cancel again refused", again.code === 1);

const dry = await hapsu(["add", "dry-user", "--project", P, "--dry-run", "--json"]);
check("dry run", dry.code === 0 && parseQueue(JSON.parse(dry.out).queue_file).length === 5);

// Read the exact bytes back and run the job's loader on them.
const credentials = await r2CredentialsFromToken(token, accountId);
const store = new R2Store({ accountId, bucket, prefix: "hapsu-jobs/gdpr/", credentials });
const obj = await store.get(QUEUE_KEY);
const text = new TextDecoder().decode(obj?.data);
const users = parseQueue(text).map((r) => r.user_id);
const expected = ["live-user-1", "race-a", "race-c", "사용자-2"];
check("final queue (CLI reader)", JSON.stringify([...users].sort()) === JSON.stringify(expected), {
  users,
});
check("strong ETag on identity GET", obj?.etag.startsWith('"') === true);

const py = spawnSync(
  "uv",
  [
    "run",
    "--project",
    `${ROOT}apps/jobs/container`,
    "--frozen",
    "--quiet",
    "python",
    `${CLI_DIR}test/gdpr_queue_check.py`,
  ],
  {
    input: JSON.stringify({
      src: `${ROOT}apps/jobs/container/src`,
      cases: [{ name: "live", data: text }],
    }),
    encoding: "utf8",
  },
);
const pyResult = py.status === 0 ? JSON.parse(py.stdout)[0] : { ok: false, error: py.stderr };
check(
  "job loader (gdpr_queue.py) accepts the live file",
  pyResult.ok === true && pyResult.rerender_equal === true,
  {
    requests: pyResult.requests?.length,
    error: pyResult.error,
  },
);

process.exitCode = failed ? 1 : 0;

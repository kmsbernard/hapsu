/**
 * #211: Ops Alert run 48598400606 crashed on the `.dockerbuild` record of a green Release run, so
 * the resolved ci-failure issue stayed open. These run the real script against a local GitHub API
 * and a `gh` stand-in that fails the way the real one did.
 */

import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  opsAlertMarker,
  opsAlertTitle,
  RELEASE_WORKFLOW_NAME,
  reportArtifactNames,
} from "../src/ops-alert.ts";

const SCRIPT = path.resolve(import.meta.dirname, "../src/ops-alert.ts");
const DOCKERBUILD = "acme~hapsu~OHONS0.dockerbuild";
const NIGHTLY = "Nightly Staging E2E";

/** Downloads `$FAKE_ARTIFACTS[name]`; null is an artifact that is not a zip. Without --name, all. */
const FAKE_GH = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, args.join(" ") + "\\n");
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const artifacts = JSON.parse(process.env.FAKE_ARTIFACTS);
const only = value("--name");
for (const name of only ? [only] : Object.keys(artifacts)) {
  if (artifacts[name] === null) {
    console.error("error downloading " + name + ": error extracting zip archive: zip: not a valid zip file");
    process.exit(1);
  }
  if (artifacts[name] === "denied") {
    console.error("HTTP 403: Resource not accessible by integration");
    process.exit(1);
  }
  fs.writeFileSync(path.join(value("--dir"), "report.json"), artifacts[name]);
}
`;

let dir: string;
let server: Server;
let writes: { method: string; url: string; body: Record<string, unknown> }[];
let artifacts: Record<string, string | null>;
let issues: { number: number; title: string; body: string }[];

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "ops-alert-run-"));
  writeFileSync(path.join(dir, "gh"), FAKE_GH);
  chmodSync(path.join(dir, "gh"), 0o755);
  writeFileSync(path.join(dir, "gh.log"), "");
  writes = [];
  issues = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const url = req.url ?? "";
      const method = req.method ?? "";
      res.setHeader("content-type", "application/json");
      if (method !== "GET") {
        writes.push({ method, url, body: JSON.parse(raw) });
        res.end(JSON.stringify({ number: 99 }));
      } else if (url.includes("/artifacts?")) {
        const listed = Object.keys(artifacts).map((name) => ({ name, expired: false }));
        res.end(JSON.stringify({ total_count: listed.length, artifacts: listed }));
      } else if (url.includes("/jobs?")) {
        const jobs = [{ name: "publish", conclusion: "failure", steps: [] }];
        res.end(JSON.stringify({ jobs }));
      } else if (url.includes("/issues?state=open")) {
        res.end(JSON.stringify(issues));
      } else {
        res.end(url.startsWith("/search/") ? '{"items":[]}' : "[]");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

async function opsAlert(workflow: string, conclusion: "success" | "failure") {
  const child = spawn(process.execPath, ["--experimental-strip-types", SCRIPT], {
    env: {
      PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
      RUNNER_TEMP: dir,
      FAKE_GH_LOG: path.join(dir, "gh.log"),
      FAKE_ARTIFACTS: JSON.stringify(artifacts),
      GH_TOKEN: "fake",
      GITHUB_REPOSITORY: "acme/hapsu",
      GITHUB_API_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      OPS_EVENT: "workflow_run",
      OPS_WORKFLOW: workflow,
      OPS_CONCLUSION: conclusion,
      OPS_HEAD_BRANCH: "main",
      OPS_HEAD_SHA: "abc123",
      OPS_RUN_URL: "https://github.com/acme/hapsu/actions/runs/10",
      OPS_RUN_ID: "10",
      OPS_RUN_AT: "2026-12-11T01:00:00Z",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  const downloads = readFileSync(path.join(dir, "gh.log"), "utf8").split("\n").filter(Boolean);
  return { code, output, downloads };
}

function openIssue(workflow: string) {
  return { number: 7, title: opsAlertTitle(workflow), body: opsAlertMarker(workflow) };
}

const closes = () => writes.filter((w) => w.method === "PATCH" && w.body.state === "closed");

describe("ops-alert run artifacts", () => {
  it("selects only unexpired report artifacts, once each", () => {
    const listed = [
      { name: "nightly-e2e-report", expired: false },
      { name: "nightly-e2e-report", expired: false },
      { name: "nightly-import-verify-report", expired: true },
      { name: DOCKERBUILD, expired: false },
      { name: "hapsu-npm-tarball", expired: false },
    ];
    expect(reportArtifactNames({ artifacts: listed })).toEqual(["nightly-e2e-report"]);
    expect(reportArtifactNames({})).toEqual([]);
    expect(reportArtifactNames(undefined)).toEqual([]);
  });

  it("closes the issue on a green Release run that carries a .dockerbuild record", async () => {
    artifacts = { [DOCKERBUILD]: null, "hapsu-npm-tarball": "{}", "hapsu-jobs-stage-bundle": "{}" };
    issues = [openIssue(RELEASE_WORKFLOW_NAME)];
    const result = await opsAlert(RELEASE_WORKFLOW_NAME, "success");
    expect(result.code, result.output).toBe(0);
    expect(result.downloads).toEqual([]);
    expect(closes().map((w) => w.url)).toEqual(["/repos/acme/hapsu/issues/7"]);
  });

  it("opens the issue on a failed Release run that carries a .dockerbuild record", async () => {
    artifacts = { [DOCKERBUILD]: null };
    const result = await opsAlert(RELEASE_WORKFLOW_NAME, "failure");
    expect(result.code, result.output).toBe(0);
    expect(result.output).not.toContain("not a valid zip");
    const opened = writes.find((w) => w.url === "/repos/acme/hapsu/issues");
    expect(opened?.body.title).toBe(opsAlertTitle(RELEASE_WORKFLOW_NAME));
    expect(opened?.body.body).toContain("`publish`");
  });

  it("still reads BLOCKED_* from the report of a green run next to a stray artifact", async () => {
    artifacts = {
      [DOCKERBUILD]: null,
      "nightly-e2e-report": JSON.stringify({ verdict: "BLOCKED_ENV" }),
    };
    const result = await opsAlert(NIGHTLY, "success");
    expect(result.code, result.output).toBe(0);
    expect(result.downloads).toHaveLength(1);
    expect(result.downloads[0]).toContain("--name nightly-e2e-report");
    const opened = writes.find((w) => w.url === "/repos/acme/hapsu/issues");
    expect(opened?.body.body).toContain("BLOCKED_ENV");
  });

  it("warns and leaves the issue as it is when a green run's report is not a zip", async () => {
    artifacts = { "nightly-e2e-report": null };
    issues = [openIssue(NIGHTLY)];
    const result = await opsAlert(NIGHTLY, "success");
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("::warning::ops-alert: skipped artifact nightly-e2e-report");
    expect(writes).toEqual([]);
  });

  it("still updates the issue when a failed run's report is not a zip", async () => {
    artifacts = { "nightly-e2e-report": null };
    issues = [openIssue(NIGHTLY)];
    const result = await opsAlert(NIGHTLY, "failure");
    expect(result.code, result.output).toBe(0);
    expect(writes.map((w) => w.method)).toEqual(["PATCH", "POST"]);
    expect(closes()).toEqual([]);
  });

  it("fails on a green run when a report cannot be downloaded for another reason", async () => {
    artifacts = { "nightly-e2e-report": "denied" };
    issues = [openIssue(NIGHTLY)];
    const result = await opsAlert(NIGHTLY, "success");
    expect(result.code).toBe(1);
    expect(result.output).toContain("artifact nightly-e2e-report download failed: HTTP 403");
    expect(writes).toEqual([]);
  });
});

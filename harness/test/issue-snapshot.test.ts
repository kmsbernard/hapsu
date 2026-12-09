import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type LiveIssue, snapshotFromIssues } from "../../packages/checks/src/issue-snapshot.ts";
import {
  checkChangedRows,
  issueReader,
  normalizeApiIssue,
  runIssuesSnapshot,
} from "../cli/issue-snapshot.ts";

const gate: LiveIssue = {
  number: 1,
  body: "<!-- hapsu-row: G2 -->",
  state: "open",
  labels: ["kind:task", "gate"],
  milestone: null,
};
const task: LiveIssue = {
  number: 2,
  body: "<!-- hapsu-row: F7 -->",
  state: "open",
  labels: ["kind:task"],
  milestone: null,
};
const snapshot = snapshotFromIssues([gate, task], []);
const closed: LiveIssue = { ...task, state: "closed", labels: [...task.labels, "status:done"] };
const finished = snapshotFromIssues([gate, closed], []);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hapsu-snapshot-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, "fixtures/issues"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "fixtures/issues/snapshot.json"), JSON.stringify(snapshot));
  fs.writeFileSync(path.join(root, "docs/gates.json"), '{"G2":"open"}');
  const log = vi.fn();
  const env = {
    GITHUB_TOKEN: "test-secret",
    GITHUB_REPOSITORY: "example/hapsu",
    GITHUB_ACTIONS: "true",
  };
  return { root, log, env };
}
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

describe("read-only GitHub snapshot IO", () => {
  it("paginates including closed issues, ignoring PRs", async () => {
    const fetcher = vi.fn<typeof fetch>();
    fetcher
      .mockResolvedValueOnce(json(Array.from({ length: 100 }, () => ({ pull_request: {} }))))
      .mockResolvedValueOnce(json([gate, closed]));
    expect(await issueReader("example/hapsu", "test-secret", fetcher).all()).toEqual([
      gate,
      closed,
    ]);
    expect(fetcher.mock.calls[1]?.[0]).toContain("state=all&per_page=100&page=2");
  });
  it.each([403, 404, 429, 500])("fails closed on HTTP %s", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json({ secret: "never log" }, status));
    await expect(issueReader("example/hapsu", "test-secret", fetcher).all()).rejects.toThrow(
      `HTTP ${status}`,
    );
  });
  it("rejects truncated pagination and malformed payloads", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        json(Array.from({ length: 100 }, () => ({ pull_request: {} }))),
      );
    await expect(issueReader("example/hapsu", "test-secret", fetcher).all()).rejects.toThrow(
      /20 pages/,
    );
    expect(fetcher).toHaveBeenCalledTimes(20);
    expect(() => normalizeApiIssue({ number: 1, state: "open" })).toThrow();
    expect(() => normalizeApiIssue({ ...gate, labels: [{}] })).toThrow();
  });
  it("checks only changed rows, including deletion and marker loss", async () => {
    const one = vi.fn(async () => closed);
    expect(await checkChangedRows(snapshot, finished, one)).toEqual([]);
    expect(one).toHaveBeenCalledExactlyOnceWith(2);
    expect(await checkChangedRows(snapshot, finished, async () => task)).toHaveLength(1);
    expect(
      await checkChangedRows(snapshot, finished, async () => ({
        ...closed,
        body: "marker removed",
      })),
    ).toHaveLength(1);
    const removed = snapshotFromIssues([gate], []);
    expect(await checkChangedRows(snapshot, removed, async () => task)).toHaveLength(1);
  });
  it("detects incorrect replacement IDs and dependency changes", async () => {
    expect(
      await checkChangedRows(snapshot, finished, async () => ({
        ...closed,
        body: "<!-- hapsu-row: H99 -->",
      })),
    ).toHaveLength(1);
    expect(
      await checkChangedRows(snapshot, finished, async () => ({
        ...closed,
        body: closed.body + "\nBlocked by #1",
      })),
    ).toHaveLength(1);
  });
  it("verifies a gate-only edit against the live mirror", async () => {
    const one = vi.fn(async () => ({
      ...gate,
      state: "closed" as const,
      labels: [...gate.labels, "status:done"],
    }));
    expect(await checkChangedRows(snapshot, snapshot, one, [1])).toHaveLength(1);
    expect(one).toHaveBeenCalledExactlyOnceWith(1);
  });
  it("refreshes deterministically, then checks without writing", async () => {
    const io = setup();
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => json([closed, gate]));
    expect(await runIssuesSnapshot([], { ...io, fetch: fetcher })).toBe(0);
    const file = path.join(io.root, "fixtures/issues/snapshot.json");
    const text = fs.readFileSync(file, "utf8");
    expect(JSON.parse(text)).toEqual(finished);
    expect(await runIssuesSnapshot(["--check"], { ...io, fetch: fetcher })).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    expect(fetcher.mock.calls.every(([, options]) => options?.method === undefined)).toBe(true);
  });
  it("fails on drift, rate limits, missing credentials, and a gate mismatch without overwriting", async () => {
    const io = setup();
    const file = path.join(io.root, "fixtures/issues/snapshot.json");
    const original = fs.readFileSync(file, "utf8");
    for (const [env, response] of [
      [io.env, json([gate, closed])],
      [io.env, json({}, 429)],
      [{ ...io.env, GITHUB_TOKEN: "" }, json([gate, task])],
    ] as const) {
      expect(
        await runIssuesSnapshot(["--check"], {
          ...io,
          env,
          fetch: vi.fn<typeof fetch>().mockResolvedValue(response),
        }),
      ).toBe(1);
      expect(fs.readFileSync(file, "utf8")).toBe(original);
    }
    const closedGate = { ...gate, state: "closed", labels: [...gate.labels, "status:done"] };
    expect(
      await runIssuesSnapshot([], {
        ...io,
        fetch: vi.fn<typeof fetch>().mockResolvedValue(json([closedGate, task])),
      }),
    ).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });
  it("refreshes an approved gate transition using live state before checking the mirror", async () => {
    const io = setup();
    fs.writeFileSync(path.join(io.root, "docs/gates.json"), '{"G2":"done"}');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        json([{ ...gate, state: "closed", labels: [...gate.labels, "status:done"] }, task]),
      );
    expect(await runIssuesSnapshot(["--check"], { ...io, fetch: fetcher })).toBe(1);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await runIssuesSnapshot([], { ...io, fetch: fetcher })).toBe(0);
    expect(await runIssuesSnapshot(["--check"], { ...io, fetch: fetcher })).toBe(0);
  });
  it("skips network only when neither snapshot nor gate changed", async () => {
    const io = setup();
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: io.root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    git("init");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "baseline",
    );
    const sha = git("rev-parse", "HEAD").trim();
    const event = path.join(io.root, "event.json");
    fs.writeFileSync(event, JSON.stringify({ pull_request: { base: { sha } } }));
    const fetcher = vi.fn<typeof fetch>();
    const env = { ...io.env, GITHUB_EVENT_PATH: event, GITHUB_TOKEN: "" };
    expect(await runIssuesSnapshot(["--check", "--changed"], { ...io, env, fetch: fetcher })).toBe(
      0,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(io.log).toHaveBeenCalledWith(expect.stringContaining("SKIP:"));
    fs.writeFileSync(path.join(io.root, "fixtures/issues/snapshot.json"), JSON.stringify(finished));
    fetcher.mockResolvedValueOnce(json(closed));
    expect(
      await runIssuesSnapshot(["--check", "--changed"], {
        ...io,
        env: { ...env, GITHUB_TOKEN: "test-secret" },
        fetch: fetcher,
      }),
    ).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toContain("/issues/2");
  });
});

// Which step a failed import names (#295, #300).
import { describe, expect, it } from "vitest";
import type { WorkflowStepInfo } from "../src/cf/api.ts";
import { lastWorkflowStep, stepErrorCategory } from "../src/commands/import.ts";

const ok = (name: string, type = "step"): WorkflowStepInfo => ({ name, type, success: true });
const bad = (name: string, message?: string, type = "step"): WorkflowStepInfo => ({
  name,
  type,
  success: false,
  ...(message === undefined
    ? {}
    : { attempts: [{ success: false, error: { name: "Error", message } }] }),
});
const running = (name: string): WorkflowStepInfo => ({ name, type: "step", success: null });

describe("lastWorkflowStep", () => {
  const rows: {
    name: string;
    status: string;
    steps: WorkflowStepInfo[] | undefined;
    want: ReturnType<typeof lastWorkflowStep>;
  }[] = [
    { name: "no steps listed", status: "errored", steps: undefined, want: null },
    { name: "empty steps", status: "errored", steps: [], want: null },
    {
      name: "the #244 list: failed fetch, then stop container and a rollback entry",
      status: "errored",
      steps: [
        ok("prepare-run-1"),
        bad("fetch-profiles b002 p50-1", "Attempt failed due to internal workflows error"),
        ok("stop container-1"),
        ok("prepare-run-1", "rollback"),
      ],
      want: {
        name: "fetch-profiles b002 p50-1",
        status: "failed",
        error_category: "platform_internal",
      },
    },
    {
      name: "failed instance: the failed step, over a trailing cleanup-run",
      status: "failed",
      steps: [ok("prepare-run-1"), bad("load b001 2026-06-12"), ok("cleanup-run-1")],
      want: { name: "load b001 2026-06-12", status: "failed" },
    },
    {
      name: "a failed cleanup step does not hide the failed work step",
      status: "errored",
      steps: [bad("stage b001"), bad("stop container-1"), ok("prepare-run-1", "rollback")],
      want: { name: "stage b001", status: "failed" },
    },
    {
      name: "the latest of two failed work steps",
      status: "errored",
      steps: [bad("probe-1"), ok("stage b001"), bad("load b001 2026-06-12")],
      want: { name: "load b001 2026-06-12", status: "failed" },
    },
    {
      name: "only a cleanup entry failed: that entry",
      status: "errored",
      steps: [ok("prepare-run-1"), bad("prepare-run-1", undefined, "rollback")],
      want: { name: "prepare-run-1", status: "failed" },
    },
    {
      name: "no step failed: the last entry, even a rollback entry (#295)",
      status: "errored",
      steps: [ok("prepare-run-1"), ok("stop container-1"), ok("prepare-run-1", "rollback")],
      want: { name: "prepare-run-1", status: "succeeded" },
    },
    {
      name: "no step failed, last unfinished (#295)",
      status: "errored",
      steps: [ok("prepare-run-1"), running("stage b001")],
      want: { name: "stage b001", status: "unfinished" },
    },
    {
      name: "terminated: the last entry",
      status: "terminated",
      steps: [bad("stage b001"), ok("stop container-1")],
      want: { name: "stop container-1", status: "succeeded" },
    },
    {
      name: "complete (verify mismatch): the last entry",
      status: "complete",
      steps: [bad("probe-1"), ok("verify-1")],
      want: { name: "verify-1", status: "succeeded" },
    },
    {
      name: "an unnamed failed step",
      status: "errored",
      steps: [{ type: "step", success: false }],
      want: { name: "(unnamed)", status: "failed" },
    },
  ];
  it.each(rows)("$name", ({ steps, status, want }) => {
    expect(lastWorkflowStep(steps, status)).toEqual(want);
  });
});

describe("stepErrorCategory", () => {
  const rows: { name: string; step: WorkflowStepInfo; want: string | undefined }[] = [
    { name: "no attempts", step: bad("x"), want: undefined },
    {
      name: "an attempt without an error",
      step: { name: "x", success: false, attempts: [{ success: false }] },
      want: undefined,
    },
    {
      name: "a Hapsu [code]",
      step: bad("x", "[mixpanel_auth] vendor says no to project 93"),
      want: "mixpanel_auth",
    },
    {
      name: "Workflows internal error",
      step: bad("x", "Attempt failed due to internal workflows error"),
      want: "platform_internal",
    },
    {
      name: "network connection lost",
      step: bad("x", "Network connection lost."),
      want: "network_lost",
    },
    {
      name: "a timeout",
      step: {
        name: "x",
        success: false,
        attempts: [{ error: { name: "WorkflowTimeoutError", message: "" } }],
      },
      want: "timeout",
    },
    { name: "vendor text", step: bad("x", "vendor says no to project 93"), want: "other" },
    {
      name: "only the last attempt counts",
      step: {
        name: "x",
        success: false,
        attempts: [
          { error: { name: "Error", message: "Network connection lost." } },
          { error: { name: "Error", message: "Attempt failed due to internal workflows error" } },
        ],
      },
      want: "platform_internal",
    },
  ];
  it.each(rows)("$name", ({ step, want }) => {
    expect(stepErrorCategory(step)).toBe(want);
  });
});

import { callMcpTool } from "./clients.ts";
import { type E2eContext, type InstanceInfo, skipFrom } from "./context.ts";
import { sqlString, toNumber } from "./stage-utils.ts";

export async function stageMcp(ctx: E2eContext): Promise<boolean> {
  const { config, deps, fixture, runId, runStage } = ctx;
  const active = ctx.info as InstanceInfo;
  // --- Stage 3: wait_visibility --------------------------------------------------------
  // Poll using `run_sql` (which has cacheTtlSeconds: null) so we never prime the 5-minute
  // Workers Cache on `get_status` or `resolve_identity` with empty/partial data.
  const visibleOk = await runStage(
    "wait_visibility",
    "Wait for Pipelines flush to Iceberg",
    async (checks) => {
      const pollStart = deps.now().getTime();
      const eventIdList = fixture.expectedEvents.map((e) => sqlString(e.event_id)).join(", ");
      const edgeIdList = fixture.expectedEdgeEventIds.map(sqlString).join(", ");
      const eventsCountSql =
        `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.events ` +
        `WHERE __ingest_ts >= now() - INTERVAL '1 hour' ` +
        `AND project_id = ${sqlString(active.project)} ` +
        `AND event_id IN (${eventIdList})`;
      const edgesCountSql =
        `SELECT COUNT(DISTINCT event_id) AS n FROM hapsu.identity_edges ` +
        `WHERE project_id = ${sqlString(active.project)} ` +
        `AND event_id IN (${edgeIdList})`;

      let polls = 0;
      let seenEvents = 0;
      let seenEdges = 0;
      let lastError: string | undefined;

      for (;;) {
        polls++;
        const evRes = await callMcpTool(deps.fetch, active.mcpUrl, active.mcpToken, "run_sql", {
          sql: eventsCountSql,
        });
        if (evRes.status === 200 && evRes.envelope?.ok) {
          seenEvents = toNumber(evRes.envelope.rows?.[0]?.[0]) ?? 0;
          lastError = undefined;
        } else {
          lastError = evRes.envelope?.error?.code ?? `HTTP ${evRes.status}`;
        }

        if (seenEvents >= fixture.expectedEvents.length) {
          const edRes = await callMcpTool(deps.fetch, active.mcpUrl, active.mcpToken, "run_sql", {
            sql: edgesCountSql,
          });
          if (edRes.status === 200 && edRes.envelope?.ok) {
            seenEdges = toNumber(edRes.envelope.rows?.[0]?.[0]) ?? 0;
            lastError = undefined;
          } else {
            lastError = edRes.envelope?.error?.code ?? `HTTP ${edRes.status}`;
          }
        }

        if (
          seenEvents >= fixture.expectedEvents.length &&
          seenEdges >= fixture.expectedEdgeEventIds.length
        ) {
          break;
        }
        if (deps.now().getTime() - pollStart >= config.visibilityTimeoutMs) {
          break;
        }
        await deps.sleep(config.pollIntervalMs);
      }

      checks.push({
        name: "events_visible_in_basin",
        ok: seenEvents >= fixture.expectedEvents.length,
        detail: `${seenEvents}/${fixture.expectedEvents.length} events${lastError ? ` (last=${lastError})` : ""}`,
      });
      checks.push({
        name: "identity_edges_visible_in_basin",
        ok: seenEdges >= fixture.expectedEdgeEventIds.length,
        detail: `${seenEdges}/${fixture.expectedEdgeEventIds.length} edges`,
      });

      return {
        polls,
        visibility_seconds: Number(((deps.now().getTime() - pollStart) / 1000).toFixed(1)),
        events_visible: seenEvents,
        edges_visible: seenEdges,
      };
    },
  );

  if (!visibleOk) {
    skipFrom(ctx, "mcp_checks", "skipped because events did not become visible before timeout");
    return false;
  }
  await runStage("mcp_checks", "Verify MCP tools and SQL guard", async (checks) => {
    // 4a. get_schema
    const schemaRes = await callMcpTool(
      deps.fetch,
      active.mcpUrl,
      active.mcpToken,
      "get_schema",
      {},
    );
    const schemaRows = schemaRes.envelope?.rows ?? [];
    const schemaCols = new Set(schemaRows.map((r) => String(r[1] ?? "")));
    const guide = Array.isArray(schemaRes.envelope?.data?.guide)
      ? (schemaRes.envelope?.data?.guide as { topic?: string }[])
      : [];
    checks.push({
      name: "get_schema_ok",
      ok:
        schemaRes.status === 200 &&
        schemaRes.envelope?.ok === true &&
        schemaCols.has("__ingest_ts") &&
        schemaCols.has("distinct_id") &&
        schemaCols.has("from_id") &&
        guide.some((g) => g.topic === "partition_pruning"),
      detail: `rows=${schemaRows.length}, topics=${guide.length}`,
    });

    // 4b. get_status
    const statusRes = await callMcpTool(deps.fetch, active.mcpUrl, active.mcpToken, "get_status", {
      project_id: active.project,
    });
    const statusCols = statusRes.envelope?.columns ?? [];
    const tableIdx = statusCols.indexOf("table_name");
    const rowsIdx = statusCols.indexOf("approx_rows");
    const latestIdx = statusCols.indexOf("latest_ingest_ts");
    const statusByTable = new Map<string, { approxRows: number; hasLatest: boolean }>();
    for (const row of statusRes.envelope?.rows ?? []) {
      const name = String(row[tableIdx] ?? "");
      statusByTable.set(name, {
        approxRows: toNumber(row[rowsIdx]) ?? 0,
        hasLatest: row[latestIdx] !== null && row[latestIdx] !== undefined,
      });
    }
    const evStat = statusByTable.get("events");
    const edStat = statusByTable.get("identity_edges");
    checks.push({
      name: "get_status_ok",
      ok:
        statusRes.status === 200 &&
        statusRes.envelope?.ok === true &&
        (evStat?.approxRows ?? 0) >= fixture.expectedEvents.length &&
        evStat?.hasLatest === true &&
        (edStat?.approxRows ?? 0) >= fixture.expectedEdgeEventIds.length &&
        edStat?.hasLatest === true,
      detail: `events=${evStat?.approxRows ?? 0}, identity_edges=${edStat?.approxRows ?? 0}`,
    });

    // 4b'. list_projects lists this run's project (#334)
    const projectsRes = await callMcpTool(
      deps.fetch,
      active.mcpUrl,
      active.mcpToken,
      "list_projects",
      {},
    );
    const projectCols = projectsRes.envelope?.columns ?? [];
    const projectIdx = projectCols.indexOf("project_id");
    const projectRowsIdx = projectCols.indexOf("approx_rows");
    const listed = (projectsRes.envelope?.rows ?? []).find(
      (row) => String(row[projectIdx] ?? "") === active.project,
    );
    const listedRows = listed ? (toNumber(listed[projectRowsIdx]) ?? 0) : 0;
    checks.push({
      name: "list_projects_includes_project",
      ok:
        projectsRes.status === 200 &&
        projectsRes.envelope?.ok === true &&
        listed !== undefined &&
        listedRows >= fixture.expectedEvents.length,
      detail: `listed=${listed !== undefined}, approx_rows=${listedRows}, projects=${projectsRes.envelope?.rows?.length ?? 0}`,
    });

    // 4c. run_sql verifies every sent event (Segment + PostHog + JSON getters + metrics)
    const eventIdList = fixture.expectedEvents.map((e) => sqlString(e.event_id)).join(", ");
    const querySql =
      `SELECT event_id, source_protocol, event_kind, event_name, distinct_id, ` +
      `json_get_str(properties, 'run_id') AS run_id, ` +
      `json_get_int(properties, 'amount') AS amount, ` +
      `json_get_int(properties, 'count') AS count_val ` +
      `FROM hapsu.events ` +
      `WHERE __ingest_ts >= now() - INTERVAL '1 hour' ` +
      `AND project_id = ${sqlString(active.project)} ` +
      `AND event_id IN (${eventIdList}) ` +
      `ORDER BY event_id`;
    const queryRes = await callMcpTool(deps.fetch, active.mcpUrl, active.mcpToken, "run_sql", {
      sql: querySql,
    });
    const qCols = queryRes.envelope?.columns ?? [];
    const colAt = (name: string) => qCols.indexOf(name);
    const byId = new Map<string, readonly unknown[]>();
    for (const row of queryRes.envelope?.rows ?? []) {
      byId.set(String(row[colAt("event_id")] ?? ""), row);
    }
    const allMatched =
      queryRes.status === 200 &&
      queryRes.envelope?.ok === true &&
      fixture.expectedEvents.every((exp) => {
        const row = byId.get(exp.event_id);
        if (!row) return false;
        return (
          String(row[colAt("source_protocol")]) === exp.source_protocol &&
          String(row[colAt("event_kind")]) === exp.event_kind &&
          String(row[colAt("event_name")]) === exp.event_name &&
          String(row[colAt("distinct_id")]) === exp.distinct_id
        );
      });
    const segTrackRow = byId.get(fixture.expectedEvents[0]?.event_id ?? "");
    const phTrackRow = byId.get(fixture.expectedEvents[3]?.event_id ?? "");
    const jsonOk =
      segTrackRow !== undefined &&
      String(segTrackRow[colAt("run_id")]) === runId &&
      toNumber(segTrackRow[colAt("amount")]) === 42 &&
      phTrackRow !== undefined &&
      String(phTrackRow[colAt("run_id")]) === runId &&
      toNumber(phTrackRow[colAt("count_val")]) === 7;
    checks.push({
      name: "run_sql_returns_sent_events",
      ok: allMatched && jsonOk,
      detail: `matched=${byId.size}/${fixture.expectedEvents.length}, json_getters=${jsonOk}`,
    });
    checks.push({
      name: "run_sql_reports_scan_metrics",
      ok:
        queryRes.envelope?.query !== null &&
        queryRes.envelope?.query !== undefined &&
        typeof queryRes.envelope.query.bytes_scanned === "number",
      detail: `bytes_scanned=${String(queryRes.envelope?.query?.bytes_scanned ?? null)}`,
    });

    // 4d. resolve_identity for Segment and PostHog identify edges
    const segResolve = await callMcpTool(
      deps.fetch,
      active.mcpUrl,
      active.mcpToken,
      "resolve_identity",
      { id: fixture.segUserId, project_id: active.project },
    );
    const segLinked = Array.isArray(segResolve.envelope?.data?.distinct_ids)
      ? (segResolve.envelope?.data?.distinct_ids as string[])
      : [];
    checks.push({
      name: "resolve_identity_segment",
      ok:
        segResolve.status === 200 &&
        segResolve.envelope?.ok === true &&
        segLinked.includes(fixture.segUserId) &&
        segLinked.includes(fixture.segAnonId),
      detail: `linked=${segLinked.length}`,
    });

    const phResolve = await callMcpTool(
      deps.fetch,
      active.mcpUrl,
      active.mcpToken,
      "resolve_identity",
      { id: fixture.phUserId, project_id: active.project },
    );
    const phLinked = Array.isArray(phResolve.envelope?.data?.distinct_ids)
      ? (phResolve.envelope?.data?.distinct_ids as string[])
      : [];
    checks.push({
      name: "resolve_identity_posthog",
      ok:
        phResolve.status === 200 &&
        phResolve.envelope?.ok === true &&
        phLinked.includes(fixture.phUserId) &&
        phLinked.includes(fixture.phAnonId),
      detail: `linked=${phLinked.length}`,
    });

    // 4e. SQL guard blocks `events` query without `__ingest_ts` predicate
    const guardRes = await callMcpTool(deps.fetch, active.mcpUrl, active.mcpToken, "run_sql", {
      sql: "SELECT event_id FROM hapsu.events LIMIT 5",
    });
    const issues = guardRes.envelope?.error?.issues ?? [];
    checks.push({
      name: "guard_blocks_missing_ingest_ts",
      ok:
        guardRes.status === 200 &&
        guardRes.envelope?.ok === false &&
        guardRes.envelope?.error?.code === "guard_rejected" &&
        issues.some((i) => i.code === "missing_ingest_ts_range") &&
        guardRes.envelope?.query?.stage === "guard",
      detail: `code=${String(guardRes.envelope?.error?.code ?? "none")}, stage=${String(guardRes.envelope?.query?.stage ?? "none")}`,
    });

    return {
      run_sql_bytes_scanned: queryRes.envelope?.query?.bytes_scanned ?? null,
      run_sql_files_scanned: queryRes.envelope?.query?.files_scanned ?? null,
      run_sql_elapsed_ms: queryRes.envelope?.query?.elapsed_ms ?? null,
    };
  });

  // MCP assertion failures do not prevent cleanup workflow verification.
  return true;
}

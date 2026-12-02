import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const criteria = {
  init: ["초기 배포", "init_duration_s < 300"],
  auth: [
    "원격 MCP Bearer 연결",
    "initialize, tools/list, tools/call, health 200 · 미인증/오인증 401",
  ],
  tools: [
    "수집 → Basin → MCP 조회",
    "두 프로토콜, 중복·병합·PII, 도구 6종과 스키마 예제 전부, 조회 지표 4종",
  ],
  guards: [
    "SQL 가드레일",
    "정적 거절·경고·LIMIT, 원격 EXPLAIN 추정값, 같은 가드의 1 B 예산 초과 거절",
  ],
  cache: [
    "메타데이터 캐시",
    "커스텀 도메인 준비 대기(최대 10분), 첫 miss → hit, 인자 변경 miss, 인증 격리, 커스텀 도메인 warm p95 < 50 ms",
  ],
  teardown: [
    "리소스 정리",
    "teardown 성공, 잔여 리소스 0, 검증 오류 0, 남은 Workers Custom Domain 0",
  ],
};

export function createReport(manualSteps, mode) {
  return {
    poc: 4,
    task: "P5",
    mode,
    started_at: new Date().toISOString(),
    prerequisites: { count: manualSteps.length, manual_steps: manualSteps },
    oauth: "NOT_IN_V0_SCOPE",
    criteria: Object.fromEntries(
      Object.entries(criteria).map(([id, [label, threshold]]) => [
        id,
        { label, threshold, status: "NOT_RUN", code: "NOT_RUN", measured: {} },
      ]),
    ),
  };
}

// Only harness-defined messages and projected measurements reach reports. Underlying
// exceptions, CLI streams, URLs, SQL and tool rows can contain credentials or PII.
export function requireCheck(ok, code) {
  if (!ok) throw new CheckFailure(code);
}
class CheckFailure extends Error {}

export async function measure(criterion, check) {
  try {
    const result = await check(criterion.measured);
    Object.assign(criterion, { status: "PASS", code: "PASS" }, result);
  } catch (error) {
    criterion.status = "FAIL";
    criterion.code = error instanceof CheckFailure ? error.message : "REQUEST_OR_RESPONSE_ERROR";
  }
  return criterion.status !== "FAIL";
}

export async function writeReport(report, outputDir, redactor) {
  report.finished_at = new Date().toISOString();
  const statuses = Object.values(report.criteria).map((c) => c.status);
  report.verdict =
    statuses.includes("FAIL") || statuses.includes("NOT_RUN")
      ? "FAIL"
      : statuses.includes("WARN")
        ? "CONDITIONAL_PASS"
        : "PASS";
  const clean = redactor.scrubValue(report);
  const { init, tools, cache, teardown } = clean.criteria;
  const value = (n, digits = 2) =>
    Number.isFinite(n) ? String(Number(n.toFixed(digits))) : "미확인";
  const markdown = [
    `# PoC 4 · 초기 배포와 원격 MCP — ${clean.verdict}`,
    "",
    `실행 모드 **${clean.mode}** · ${clean.started_at} ~ ${clean.finished_at} (UTC)`,
    "",
    `초기 배포 **${value(init.measured.init_duration_s)}초**, 데이터 가시화 **${value(tools.measured.visibility_s)}초**, 정리 **${value(teardown.measured.teardown_duration_s)}초**, 잔여 리소스 **${value(teardown.measured.remaining_resources)}**, 남은 커스텀 도메인 **${value(teardown.measured.remaining_custom_domains)}**.`,
    `캐시 히트 서버 조회 시간(\`cache.lookup_ms\`)은 p50 **${value(cache.measured.p50_ms)} ms**, p95 **${value(cache.measured.p95_ms)} ms**이며(클라이언트 왕복 RTT p50 **${value(cache.measured.client_p50_ms)} ms**, p95 **${value(cache.measured.client_p95_ms)} ms**), 판정에는 반올림 전 서버 조회 시간 p95를 사용합니다.`,
    "",
    `사전 준비 ${clean.prerequisites.count}단계 (배포 시간에서 제외)`,
    "",
    ...clean.prerequisites.manual_steps.map((s, i) => `${i + 1}. ${s}`),
    "",
    "| 기준 | 판정 | 통과 조건 |",
    "| --- | --- | --- |",
    ...Object.values(clean.criteria).map(
      (c) => `| ${c.label} | ${c.status} · ${c.code} | ${c.threshold} |`,
    ),
    "",
    "OAuth 클라이언트는 작업 계획 §8 결정에 따라 NOT_IN_V0_SCOPE입니다. Bearer 연결은 Streamable HTTP 클라이언트로 확인합니다.",
    "캐시 지연 판정은 Worker 내부 `ToolResultCache.fetch` I/O 경계에서 측정한 `cache.lookup_ms`를 사용합니다(Cloudflare Workers의 Spectre 완화 특성상 순수 CPU 구간은 제외). 실행 머신 기준 전체 HTTP 왕복 시간(`client_p50_ms`/`client_p95_ms`)은 ISP·PoP 라우팅 참고치로 함께 기록합니다. workers.dev 단독 실행은 커스텀 도메인 항목을 SKIP_NEEDS_CUSTOM_DOMAIN으로 남깁니다.",
    "배포된 MCP의 도구 이름은 run_sql과 resolve_identity입니다. 반환된 timeline_sql을 실행해 병합 타임라인을 확인합니다.",
    "",
    ...Object.values(clean.criteria).flatMap((c) => [
      `## ${c.label}`,
      "",
      "```json",
      JSON.stringify(c.measured, null, 2),
      "```",
      "",
    ]),
  ].join("\n");
  await mkdir(outputDir, { recursive: true });
  await writeFile(join(outputDir, "report.json"), `${JSON.stringify(clean, null, 2)}\n`);
  await writeFile(join(outputDir, "report.md"), markdown);
  return clean;
}

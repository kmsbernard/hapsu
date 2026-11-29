/**
 * resolve_identity's SQL before M6 (commit 81d5a70), kept only so the recorder can show on the
 * real engine that the one-scan rewrite returns the same rows. Not used by the Worker.
 */

export function legacyResolveIdentitySql(
  namespace: string,
  id: string,
  project: string | undefined,
): string {
  const ed = `${namespace}.identity_edges`;
  const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
  const projectFilter = project === undefined ? "" : `\n      AND e1.project_id = ${lit(project)}`;
  return `WITH first_edge AS (
  SELECT project_id, from_id, to_id, received_at
  FROM (
    SELECT e1.project_id, e1.from_id, e1.to_id, e1.received_at,
           ROW_NUMBER() OVER (PARTITION BY e1.project_id, e1.from_id ORDER BY e1.received_at, e1.to_id) AS rn
    FROM ${ed} e1
    WHERE e1.edge_type IN ('identify', 'observed')${projectFilter}
      AND NOT EXISTS (
        SELECT 1 FROM ${ed} e2
        WHERE e2.project_id = e1.project_id AND e2.to_id = e1.from_id
      )
  ) ranked
  WHERE rn = 1
),
person AS (
  SELECT project_id, to_id AS person_id FROM first_edge WHERE from_id = ${lit(id)}
  UNION
  SELECT project_id, to_id AS person_id FROM first_edge WHERE to_id = ${lit(id)}
)
SELECT p.project_id, p.person_id, p.person_id AS distinct_id, 'account' AS role,
       CAST(NULL AS TIMESTAMP) AS linked_at
FROM person p
UNION ALL
SELECT p.project_id, p.person_id, fe.from_id AS distinct_id, 'anonymous' AS role,
       fe.received_at AS linked_at
FROM person p
JOIN first_edge fe ON fe.project_id = p.project_id AND fe.to_id = p.person_id
ORDER BY 1, 2, 4, 5, 3
LIMIT 1001`;
}

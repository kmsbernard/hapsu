# Recorded results

Written by `postprocess/postprocess.ts`, one pair per SDK and platform:
`<sdk>-<version>-<platform>.json` (every measurement) and `.md` (the tables). Same shape as
`apps/ingest/contract/results/`: the observed retry table with the `responses.ts` row and a
verdict per status, the Segment 401 long run, the PostHog identity answers (PoC 5 ②), the
promoted-column fill rates (PoC 5 ③), Worker findings, the diff against the constructed
fixtures, and the side calls. Empty until a recording session is processed.

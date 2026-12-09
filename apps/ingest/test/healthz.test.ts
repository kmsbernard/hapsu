// spec: 6.7.requirements
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("answers /healthz", async () => {
  const res = await SELF.fetch("https://hapsu.test/healthz");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, service: "hapsu-ingest" });
});

it("returns 404 for unknown paths", async () => {
  const res = await SELF.fetch("https://hapsu.test/nope");
  expect(res.status).toBe(404);
});

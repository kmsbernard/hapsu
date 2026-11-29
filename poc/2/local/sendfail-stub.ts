// Local stand-in for the send-failure Worker, for rehearsing the harness only (the real fault
// must come from a deployed Worker whose events `send()` fails; see README "send() failure").
// While broken it answers what the ingest Worker answers when `send()` throws
// (503 {"error":"send_failed"}); once restored it forwards requests to the real local Worker.
//
//   node --experimental-transform-types --no-warnings poc/2/local/sendfail-stub.ts <port> <upstream>
//   curl -X POST localhost:<port>/__break    curl -X POST localhost:<port>/__restore
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8798);
const upstream = (process.argv[3] ?? "http://localhost:8799").replace(/\/$/, "");
let broken = true;

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (req.url === "/__break" || req.url === "/__restore") {
    broken = req.url === "/__break";
    res.writeHead(200).end(JSON.stringify({ broken }));
    return;
  }
  if (broken) {
    res.writeHead(503, { "content-type": "application/json" }).end('{"error":"send_failed"}');
    return;
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string" && k !== "host" && k !== "connection") headers[k] = v;
  }
  const upstreamRes = await fetch(upstream + (req.url ?? "/"), {
    method: req.method ?? "POST",
    headers,
    body: Buffer.concat(chunks),
  });
  res.writeHead(upstreamRes.status, { "content-type": "application/json" });
  res.end(await upstreamRes.text());
}).listen(port, () => console.log(`sendfail stub on ${port} -> ${upstream} (broken)`));

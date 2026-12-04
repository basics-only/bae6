import { appendFileSync } from "node:fs";
import { workloadToken } from "../acme.mjs";

// spike runs low, very high, then low again, so the last row shows recovery.
const PROFILES = {
  smoke: { levels: [1, 4], seconds: 10 },
  average: { levels: [16, 64], seconds: 30 },
  stress: { levels: [64, 256, 512], seconds: 30 },
  spike: { levels: [4, 1024, 4], seconds: 15 },
  soak: { levels: [64], seconds: 600 },
};
const profileName = process.env.LOAD_PROFILE ?? "smoke";
const profile = PROFILES[profileName];
if (!profile) {
  throw new Error(`LOAD_PROFILE must be one of ${Object.keys(PROFILES)}`);
}
const seconds = Number(process.env.LOAD_SECONDS || profile.seconds);
if (!(seconds > 0 && seconds <= 600)) {
  throw new Error("LOAD_SECONDS must be between 1 and 600");
}
const levels = process.env.LOAD_CONCURRENCY
  ? process.env.LOAD_CONCURRENCY.split(",").map(Number)
  : profile.levels;
if (levels.some((n) => !Number.isInteger(n) || n < 1 || n > 1024)) {
  throw new Error("LOAD_CONCURRENCY must be integers between 1 and 1024");
}
const requestTimeoutMs = 10_000;

// authn tokens last 300 s, so refresh well before that.
const tokens = {};
async function refresh() {
  tokens.ai = await workloadToken("research-agent", "bae6-ai");
  tokens.context = await workloadToken("research-agent", "bae6-context");
  tokens.authz = await workloadToken("research-agent", "bae6-authz");
}
await refresh();
setInterval(refresh, 120_000).unref();

const signal = () => AbortSignal.timeout(requestTimeoutMs);
const post = (url, token, body) =>
  fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: signal(),
  });
// Each scenario ends in a bae6-authz decision: chat and search through the service middleware, check directly.
const scenarios = {
  chat: () =>
    post("http://127.0.0.1:8081/v1/chat/completions", tokens.ai, {
      model: "chat-mock",
      messages: [{ role: "user", content: "hello" }],
    }),
  search: () =>
    post("http://127.0.0.1:8083/v1/collections/kb/search", tokens.context, {
      query: "expense reimbursement",
      limit: 5,
    }),
  check: () =>
    post("http://127.0.0.1:8080/v1/tenant/check", tokens.authz, {
      resourceType: "api",
      resourceId: "agent-runs-read",
    }),
};

const pct = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;

async function once(run) {
  const start = performance.now();
  try {
    const res = await run();
    await res.arrayBuffer();
    return { status: res.status, ms: performance.now() - start };
  } catch (e) {
    return { status: `error:${e.name}`, ms: performance.now() - start };
  }
}

const setup = await fetch("http://127.0.0.1:8083/v1/collections/kb", {
  method: "PUT",
  headers: { authorization: `Bearer ${tokens.context}` },
});
if (!setup.ok) throw new Error(`collection kb: ${setup.status}`);

const results = [];
for (const concurrency of levels) {
  for (const [name, run] of Object.entries(scenarios)) {
    const ok = [];
    let requests = 0;
    const statuses = {};
    const started = performance.now();
    const end = Date.now() + seconds * 1000;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (Date.now() < end) {
          const { status, ms } = await once(run);
          requests++;
          statuses[status] = (statuses[status] ?? 0) + 1;
          if (status === 200) ok.push(ms);
        }
      }),
    );
    const elapsed = (performance.now() - started) / 1000;
    ok.sort((a, b) => a - b);
    const result = {
      profile: profileName,
      scenario: name,
      concurrency,
      requests,
      rps: Math.round(requests / elapsed),
      okRps: Math.round(ok.length / elapsed),
      okP50ms: Math.round(pct(ok, 0.5)),
      okP95ms: Math.round(pct(ok, 0.95)),
      okP99ms: Math.round(pct(ok, 0.99)),
      statuses,
    };
    results.push(result);
    console.log(JSON.stringify(result));
  }
}

const broken = results.filter(
  (r) => r.concurrency === levels[0] && r.okRps === 0,
);
if (broken.length) {
  console.error(
    `no 200s at ${levels[0]} users: ${broken.map((r) => r.scenario)}`,
  );
  process.exitCode = 1;
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map(
    (r) =>
      `| ${r.scenario} | ${r.concurrency} | ${r.requests} | ${r.okRps} | ${r.okP50ms} / ${r.okP95ms} / ${r.okP99ms} | ${Object.entries(
        r.statuses,
      )
        .map(([s, n]) => `${n} x ${s}`)
        .join(", ")} |`,
  );
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `### Load profile ${profileName}: ${seconds}s per row, latency of 200s only`,
      "| Scenario | Users | Requests | ok rps | p50 / p95 / p99 ms | Statuses |",
      "|---|---|---|---|---|---|",
      ...rows,
      "",
    ].join("\n"),
  );
}

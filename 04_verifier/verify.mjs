import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, execSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const TARGET = path.resolve(process.argv[2] || "../03_reference_solution");
const PYTHON_BIN = process.env.PYTHON_BIN || "python3";
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

async function waitUp(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timeout waiting for ${url}`);
}

async function stopProc(p) {
  if (!p || p.killed) return;
  p.kill("SIGTERM");
  await Promise.race([
    new Promise((res) => p.once("exit", res)),
    new Promise((res) => setTimeout(res, 2500)),
  ]);
  if (!p.killed) p.kill("SIGKILL");
}

function seedLegacyV1Db(dbPath) {
  execFileSync(
    PYTHON_BIN,
    [
      "-c",
      `import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("CREATE TABLE incidents (id TEXT PRIMARY KEY, title TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")
c.execute("INSERT INTO incidents (id,title,severity,status,owner) VALUES (?,?,?,?,?)", ("INC-1001","Checkout webhook timeout","P1","OPEN","alice.ops"))
c.execute("INSERT INTO incidents (id,title,severity,status,owner) VALUES (?,?,?,?,?)", ("INC-1002","Legacy shard replica lag","P2","RESOLVED","bob.sre"))
c.execute("INSERT INTO incidents (id,title,severity,status,owner) VALUES (?,?,?,?,?)", ("INC-LEGACY-99","Pre-migration custom record","P1","OPEN","dana.oncall"))
c.commit()
c.close()`,
      dbPath,
    ],
    { stdio: "pipe" }
  );
}

function startBackend(apiPort, dbPath) {
  return spawn(
    PYTHON_BIN,
    ["-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", String(apiPort)],
    {
      cwd: path.join(TARGET, "backend"),
      env: { ...process.env, INCIDENT_DB_PATH: dbPath },
      stdio: "pipe",
    }
  );
}

const results = [];
function record(id, ok, detail = "") {
  results.push({ id, ok: Boolean(ok), detail });
}

const apiPort = await freePort();
const webPort = await freePort();
const dbPath = path.join("/tmp", `inc_${Date.now()}_${process.pid}.db`);
seedLegacyV1Db(dbPath);
const apiBase = `http://127.0.0.1:${apiPort}`;
const webBase = `http://127.0.0.1:${webPort}`;

let apiProc = startBackend(apiPort, dbPath);
let webProc = null;

try {
  await waitUp(`${apiBase}/healthz`);

  // V-01: readyz + non-destructive v1 -> v2 schema migration preserving legacy INC-LEGACY-99 + v1 keys + v2 defaults
  let v01 = false;
  try {
    const rdy = await fetch(`${apiBase}/readyz`);
    const list = await fetch(`${apiBase}/api/v1/incidents`).then((r) => r.json());
    const legacy = (list.incidents || []).find((x) => x.id === "INC-LEGACY-99");
    v01 =
      rdy.status === 200 &&
      list.incidents.length === 3 &&
      Boolean(legacy) &&
      legacy.title === "Pre-migration custom record" &&
      legacy.tier === "T1" &&
      legacy.escalation_count === 0 &&
      "sla_minutes" in legacy &&
      "updated_at" in legacy;
  } catch {}
  record("V-01", v01, "non-destructive v1->v2 migration & readyz");

  // V-02: strict state machine OPEN -> ACKNOWLEDGED -> RESOLVED; skip or reopen returns 409
  let v02 = false;
  try {
    await fetch(`${apiBase}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "INC-SM-02", title: "State machine isolated test", severity: "P2", owner: "sm.ops", tier: "T1" }),
    });
    const skip = await fetch(`${apiBase}/api/v1/incidents/INC-SM-02/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: "RESOLVED" }),
    });
    const ack = await fetch(`${apiBase}/api/v1/incidents/INC-SM-02/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: "ACKNOWLEDGED" }),
    });
    const ackBody = await ack.json();
    const res = await fetch(`${apiBase}/api/v1/incidents/INC-SM-02/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: "RESOLVED" }),
    });
    const reopen = await fetch(`${apiBase}/api/v1/incidents/INC-SM-02/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: "OPEN" }),
    });
    v02 = skip.status === 409 && ack.status === 200 && Boolean(ackBody.acknowledged_at) && res.status === 200 && reopen.status === 409;
  } catch {}
  record("V-02", v02, "strict state machine transition guard");

  // V-03: bulk escalate all-or-nothing rollback when mixed with RESOLVED INC-1002
  let v03 = false;
  try {
    await fetch(`${apiBase}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "INC-BULK-FAIL", title: "Atomic rollback target", severity: "P2", owner: "blk.ops", tier: "T1" }),
    });
    const r = await fetch(`${apiBase}/api/v1/incidents/escalate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incident_ids: ["INC-BULK-FAIL", "INC-1002"], target_tier: "T3" }),
    });
    const list = await fetch(`${apiBase}/api/v1/incidents`).then((x) => x.json());
    const blk = list.incidents.find((x) => x.id === "INC-BULK-FAIL");
    v03 = r.status === 409 && blk.tier === "T1" && blk.escalation_count === 0;
  } catch {}
  record("V-03", v03, "atomic all-or-nothing bulk escalate rollback");

  // V-04: valid multi-ID bulk escalate updates tier, increments escalation_count, writes audit_events
  let v04 = false;
  try {
    await fetch(`${apiBase}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "INC-BULK-1", title: "Batch queue saturation", severity: "P1", owner: "ops.1", tier: "T1" }),
    });
    await fetch(`${apiBase}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "INC-BULK-2", title: "Redis connection spike", severity: "P1", owner: "ops.2", tier: "T1" }),
    });
    const r = await fetch(`${apiBase}/api/v1/incidents/escalate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incident_ids: ["INC-BULK-1", "INC-BULK-2"], target_tier: "T2" }),
    });
    const body = await r.json();
    const aud = await fetch(`${apiBase}/api/v1/incidents/INC-BULK-1/audit`).then((x) => x.json());
    const hasEscAudit = (aud.events || []).some((e) => e.action === "ESCALATED");
    v04 =
      r.status === 200 &&
      body.escalated.length === 2 &&
      body.escalated.every((x) => x.tier === "T2" && x.escalation_count === 1) &&
      hasEscAudit;
  } catch {}
  record("V-04", v04, "valid bulk escalate & audit log");

  // V-05: SIGTERM restart persistence (verify exact new transition audit event persisted)
  let v05 = false;
  try {
    const preAud = await fetch(`${apiBase}/api/v1/incidents/INC-1001/audit`).then((r) => r.json());
    const preCnt = (preAud.events || []).length;
    await fetch(`${apiBase}/api/v1/incidents/INC-1001/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: "ACKNOWLEDGED", actor: "persist.tester" }),
    });
    await stopProc(apiProc);
    apiProc = startBackend(apiPort, dbPath);
    await waitUp(`${apiBase}/healthz`);
    const list = await fetch(`${apiBase}/api/v1/incidents`).then((r) => r.json());
    const inc1 = list.incidents.find((x) => x.id === "INC-1001");
    const aud = await fetch(`${apiBase}/api/v1/incidents/INC-1001/audit`).then((r) => r.json());
    const events = aud.events || [];
    const latest = events[events.length - 1];
    v05 =
      inc1.status === "ACKNOWLEDGED" &&
      events.length === preCnt + 1 &&
      Boolean(latest) &&
      latest.incident_id === "INC-1001" &&
      latest.action === "TRANSITION" &&
      latest.detail.includes("OPEN -> ACKNOWLEDGED") &&
      latest.detail.includes("persist.tester");
  } catch {}
  record("V-05", v05, "state & exact audit event persistence across restart");

  // V-06: API tier/severity filter & create input validation
  let v06 = false;
  try {
    const t2 = await fetch(`${apiBase}/api/v1/incidents?tier=T2&severity=P1`).then((r) => r.json());
    const bad = await fetch(`${apiBase}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "INC-BAD", title: "", severity: "P9", owner: "qa" }),
    });
    v06 = t2.incidents.length >= 2 && (bad.status === 422 || bad.status === 400);
  } catch {}
  record("V-06", v06, "query filtering & Pydantic validation");

  // V-07: frontend TypeScript & Vite build
  let v07 = false;
  try {
    execSync("npx tsc --noEmit && npm run build", { cwd: path.join(TARGET, "frontend"), stdio: "pipe" });
    v07 = fs.existsSync(path.join(TARGET, "frontend/dist/index.html"));
  } catch {}
  record("V-07", v07, "React tsc & vite build");

  // V-08: Playwright React live UI E2E (URL tier sync + Resolve INC-1001 + create INC-2001 + reload check)
  let v08 = false;
  try {
    if (v07) {
      webProc = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], {
        cwd: path.join(TARGET, "frontend"),
        stdio: "pipe",
      });
      await waitUp(webBase);
      const browser = await chromium.launch({
        executablePath: fs.existsSync(MAC_CHROME) ? MAC_CHROME : undefined,
        headless: true,
      });
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await ctx.addInitScript((url) => { window.__API_BASE__ = url; }, apiBase);
      const page = await ctx.newPage();
      const errs = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });

      await page.goto(webBase, { waitUntil: "networkidle" });
      await page.getByTestId("res-btn-INC-1001").click();
      await page.waitForFunction(() => document.querySelector('[data-testid="inc-status-INC-1001"]')?.textContent === "RESOLVED");

      await page.getByTestId("new-inc-id").fill("INC-2001");
      await page.getByTestId("new-inc-title").fill("Edge ingress certificate warning");
      await page.getByTestId("new-inc-submit").click();
      await page.getByTestId("inc-row-INC-2001").waitFor({ timeout: 5000 });

      await page.getByTestId("tier-filter").selectOption("T1");
      const urlHasTier = page.url().includes("tier=T1");
      await page.reload({ waitUntil: "networkidle" });
      const inc1Status = await page.getByTestId("inc-status-INC-1001").innerText();
      v08 = urlHasTier && inc1Status === "RESOLVED" && errs.length === 0;
      await browser.close();
    }
  } catch {}
  record("V-08", v08, "Playwright React+FastAPI evolution UI E2E");
} finally {
  await stopProc(webProc);
  await stopProc(apiProc);
  for (const suffix of ["", "-wal", "-shm"]) {
    try { fs.unlinkSync(dbPath + suffix); } catch {}
  }
}

const passed = results.filter((r) => r.ok).length;
const out = { total: results.length, passed, results };
console.log(JSON.stringify(out, null, 2));
process.exit(passed === results.length ? 0 : 1);

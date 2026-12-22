import os
import sqlite3
from contextlib import asynccontextmanager
from typing import List, Literal, Optional
from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

DB_PATH = os.environ.get("INCIDENT_DB_PATH", "/tmp/incident_v2.db")
ALLOWED_TRANSITIONS = {
    "OPEN": "ACKNOWLEDGED",
    "ACKNOWLEDGED": "RESOLVED",
}


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=10.0, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def ensure_migrated():
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """CREATE TABLE IF NOT EXISTS incidents (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                severity TEXT NOT NULL,
                status TEXT NOT NULL,
                owner TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                tier TEXT NOT NULL DEFAULT 'T1',
                escalation_count INTEGER NOT NULL DEFAULT 0,
                sla_minutes INTEGER NOT NULL DEFAULT 30,
                acknowledged_at TEXT
            )"""
        )
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(incidents)").fetchall()}
        if "tier" not in cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN tier TEXT NOT NULL DEFAULT 'T1'")
        if "escalation_count" not in cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN escalation_count INTEGER NOT NULL DEFAULT 0")
        if "sla_minutes" not in cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN sla_minutes INTEGER NOT NULL DEFAULT 30")
        if "acknowledged_at" not in cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN acknowledged_at TEXT")

        conn.execute(
            """CREATE TABLE IF NOT EXISTS audit_events (
                event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                incident_id TEXT NOT NULL,
                action TEXT NOT NULL,
                detail TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )"""
        )
        if conn.execute("SELECT COUNT(*) FROM incidents").fetchone()[0] == 0:
            conn.execute(
                "INSERT INTO incidents (id, title, severity, status, owner, tier) VALUES (?, ?, ?, ?, ?, ?)",
                ("INC-1001", "Checkout webhook timeout", "P1", "OPEN", "alice.ops", "T1"),
            )
            conn.execute(
                "INSERT INTO incidents (id, title, severity, status, owner, tier) VALUES (?, ?, ?, ?, ?, ?)",
                ("INC-1002", "Legacy shard replica lag", "P2", "RESOLVED", "bob.sre", "T1"),
            )
        conn.execute("COMMIT")
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    ensure_migrated()
    yield


app = FastAPI(title="IncidentPulse v2", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


class CreateIncidentReq(BaseModel):
    id: str = Field(..., min_length=3, max_length=32)
    title: str = Field(..., min_length=1, max_length=140)
    severity: Literal["P1", "P2", "P3"]
    owner: str = Field(..., min_length=1, max_length=80)
    tier: Literal["T1", "T2", "T3"] = "T1"


class TransitionReq(BaseModel):
    target_status: Literal["OPEN", "ACKNOWLEDGED", "RESOLVED"]
    actor: str = Field(default="oncall.bot", min_length=1, max_length=80)


class EscalateReq(BaseModel):
    incident_ids: List[str] = Field(..., min_length=1)
    target_tier: Literal["T1", "T2", "T3"]


def row_dict(r: sqlite3.Row) -> dict:
    return {
        "id": r["id"],
        "title": r["title"],
        "severity": r["severity"],
        "status": r["status"],
        "owner": r["owner"],
        "updated_at": r["updated_at"],
        "tier": r["tier"],
        "escalation_count": r["escalation_count"],
        "sla_minutes": r["sla_minutes"],
        "acknowledged_at": r["acknowledged_at"],
    }


@app.get("/healthz")
def healthz():
    return {"status": "ok", "version": "v2"}


@app.get("/readyz")
def readyz(response: Response):
    conn = get_conn()
    try:
        cnt = conn.execute("SELECT COUNT(*) FROM incidents").fetchone()[0]
        return {"status": "ready", "incidents": cnt}
    except Exception as exc:
        response.status_code = 503
        return {"status": "unavailable", "detail": str(exc)}
    finally:
        conn.close()


@app.get("/api/v1/incidents")
def list_incidents(tier: Optional[str] = None, severity: Optional[str] = None):
    conn = get_conn()
    try:
        q = "SELECT * FROM incidents WHERE 1=1"
        args = []
        if tier:
            q += " AND tier = ?"
            args.append(tier)
        if severity:
            q += " AND severity = ?"
            args.append(severity)
        q += " ORDER BY id ASC"
        rows = conn.execute(q, args).fetchall()
        return {"incidents": [row_dict(r) for r in rows]}
    finally:
        conn.close()


@app.post("/api/v1/incidents")
def create_incident(req: CreateIncidentReq):
    inc_id = req.id.strip()
    title = req.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="title cannot be blank")
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM incidents WHERE id = ?", (inc_id,)).fetchone():
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=409, detail="incident already exists")
        conn.execute(
            "INSERT INTO incidents (id, title, severity, status, owner, tier, escalation_count, sla_minutes) "
            "VALUES (?, ?, ?, 'OPEN', ?, ?, 0, 30)",
            (inc_id, title, req.severity, req.owner.strip(), req.tier),
        )
        conn.execute(
            "INSERT INTO audit_events (incident_id, action, detail) VALUES (?, 'CREATED', ?)",
            (inc_id, f"Created {req.severity} on {req.tier}"),
        )
        row = conn.execute("SELECT * FROM incidents WHERE id = ?", (inc_id,)).fetchone()
        conn.execute("COMMIT")
        return row_dict(row)
    except HTTPException:
        raise
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@app.post("/api/v1/incidents/{inc_id}/transition")
def transition_incident(inc_id: str, req: TransitionReq):
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT * FROM incidents WHERE id = ?", (inc_id,)).fetchone()
        if not row:
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=404, detail="incident not found")
        cur_status = row["status"]
        expected_next = ALLOWED_TRANSITIONS.get(cur_status)
        if expected_next != req.target_status:
            conn.execute("ROLLBACK")
            raise HTTPException(status_code=409, detail=f"invalid transition {cur_status} -> {req.target_status}")
        if req.target_status == "ACKNOWLEDGED":
            conn.execute(
                "UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
                (inc_id,),
            )
        else:
            conn.execute(
                "UPDATE incidents SET status = 'RESOLVED', updated_at = datetime('now') WHERE id = ?",
                (inc_id,),
            )
        conn.execute(
            "INSERT INTO audit_events (incident_id, action, detail) VALUES (?, 'TRANSITION', ?)",
            (inc_id, f"{cur_status} -> {req.target_status} by {req.actor}"),
        )
        updated = conn.execute("SELECT * FROM incidents WHERE id = ?", (inc_id,)).fetchone()
        conn.execute("COMMIT")
        return row_dict(updated)
    except HTTPException:
        raise
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@app.post("/api/v1/incidents/escalate")
def bulk_escalate(req: EscalateReq):
    ids = [i.strip() for i in req.incident_ids if i.strip()]
    if not ids:
        raise HTTPException(status_code=422, detail="empty incident_ids")
    conn = get_conn()
    try:
        conn.execute("BEGIN IMMEDIATE")
        rows = {}
        for iid in ids:
            r = conn.execute("SELECT * FROM incidents WHERE id = ?", (iid,)).fetchone()
            if not r:
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=404, detail=f"missing incident {iid}")
            if r["status"] == "RESOLVED":
                conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail=f"cannot escalate resolved incident {iid}")
            rows[iid] = r

        updated_list = []
        for iid in ids:
            conn.execute(
                "UPDATE incidents SET tier = ?, escalation_count = escalation_count + 1, updated_at = datetime('now') WHERE id = ?",
                (req.target_tier, iid),
            )
            conn.execute(
                "INSERT INTO audit_events (incident_id, action, detail) VALUES (?, 'ESCALATED', ?)",
                (iid, f"Escalated to {req.target_tier}"),
            )
            updated_list.append(row_dict(conn.execute("SELECT * FROM incidents WHERE id = ?", (iid,)).fetchone()))
        conn.execute("COMMIT")
        return {"escalated": updated_list, "target_tier": req.target_tier}
    except HTTPException:
        raise
    except Exception:
        conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


@app.get("/api/v1/incidents/{inc_id}/audit")
def get_audit(inc_id: str):
    conn = get_conn()
    try:
        if not conn.execute("SELECT 1 FROM incidents WHERE id = ?", (inc_id,)).fetchone():
            raise HTTPException(status_code=404, detail="incident not found")
        events = [
            dict(r)
            for r in conn.execute(
                "SELECT event_id, incident_id, action, detail, created_at FROM audit_events WHERE incident_id = ? ORDER BY event_id ASC",
                (inc_id,),
            ).fetchall()
        ]
        return {"events": events}
    finally:
        conn.close()

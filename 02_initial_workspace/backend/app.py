import os
import sqlite3
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

DB_PATH = os.environ.get("INCIDENT_DB_PATH", "/tmp/incident_v1.db")
app = FastAPI(title="IncidentPulse v1")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


def get_conn():
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_v1():
    conn = get_conn()
    conn.execute(
        """CREATE TABLE IF NOT EXISTS incidents (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            severity TEXT NOT NULL,
            status TEXT NOT NULL,
            owner TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )"""
    )
    if conn.execute("SELECT COUNT(*) FROM incidents").fetchone()[0] == 0:
        conn.execute(
            "INSERT INTO incidents (id, title, severity, status, owner) VALUES (?, ?, ?, ?, ?)",
            ("INC-1001", "Checkout webhook timeout", "P1", "OPEN", "alice.ops"),
        )
        conn.execute(
            "INSERT INTO incidents (id, title, severity, status, owner) VALUES (?, ?, ?, ?, ?)",
            ("INC-1002", "Legacy shard replica lag", "P2", "RESOLVED", "bob.sre"),
        )
    conn.commit()
    conn.close()


init_v1()


class TransitionReq(BaseModel):
    target_status: str


@app.get("/healthz")
def healthz():
    return {"status": "ok", "version": "v1"}


@app.get("/api/v1/incidents")
def list_incidents():
    conn = get_conn()
    rows = [dict(r) for r in conn.execute("SELECT * FROM incidents ORDER BY id").fetchall()]
    conn.close()
    return {"incidents": rows}


@app.post("/api/v1/incidents/{inc_id}/transition")
def transition_v1(inc_id: str, req: TransitionReq):
    # v1 bug: overwrites status blindly with zero state machine guard
    conn = get_conn()
    row = conn.execute("SELECT * FROM incidents WHERE id = ?", (inc_id,)).fetchone()
    if not row:
        conn.close()
        raise HTTPException(status_code=404, detail="incident not found")
    conn.execute("UPDATE incidents SET status = ?, updated_at = datetime('now') WHERE id = ?", (req.target_status, inc_id))
    conn.commit()
    conn.close()
    return {"id": inc_id, "status": req.target_status}

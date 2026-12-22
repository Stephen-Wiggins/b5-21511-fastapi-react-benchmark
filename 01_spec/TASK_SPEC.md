# B5-21511: IncidentPulse — On-Call Incident & SLA Escalation Evolution (`v1 -> v2`)

## Context
**IncidentPulse** is an existing **v1** on-call alerting tool built with **FastAPI + SQLite (`backend/app.py`)** and **React 19 + TypeScript (`frontend/`)**.

## Starter State (`02_initial_workspace/`)
The legacy v1 database contains table `incidents(id, title, severity, status, owner, updated_at)` with existing rows (e.g. `INC-1001`, `INC-1002`), no escalation tiers, no audit trail, and unguarded transitions allowing closed incidents to reopen.

## Evolution Requirements (v2)
1. **Non-Destructive v1 -> v2 Schema Migration & Readiness (`GET /readyz`)**:
   - On startup, inspect existing SQLite `incidents` columns and migrate idempotently (adding `tier` default `'T1'`, `escalation_count` default `0`, `sla_minutes` default `30`, `acknowledged_at` NULL) plus create `audit_events`. **Never wipe or overwrite pre-existing v1 rows.**
   - API responses MUST preserve all legacy v1 fields (`id, title, severity, status, owner, updated_at`) alongside the new v2 fields.
2. **Strict Incident Lifecycle State Machine (`POST /api/v1/incidents/{id}/transition`)**:
   - Allowed transitions strictly: `OPEN -> ACKNOWLEDGED`, `ACKNOWLEDGED -> RESOLVED`.
   - Any other transition (including `OPEN -> RESOLVED` skip or `RESOLVED -> OPEN` / `RESOLVED -> ACKNOWLEDGED` reopen) must return `409 Conflict` without modifying status.
   - Valid transitions record `acknowledged_at` (when moving to `ACKNOWLEDGED`) and append a row in `audit_events`.
3. **Atomic All-or-Nothing Bulk Escalation (`POST /api/v1/incidents/escalate`)**:
   - Request `{ "incident_ids": [...], "target_tier": "T1"|"T2"|"T3" }`.
   - Run in one SQLite atomic transaction: if **any** ID does not exist (`404`) OR is `RESOLVED` (`409`), roll back **all** changes so zero incidents are escalated and zero audit entries are added.
   - Otherwise update `tier`, increment `escalation_count`, update `updated_at`, and append `audit_events`.
4. **Filtering, Validation & Restart Persistence**:
   - `GET /api/v1/incidents?tier=...&severity=...` filters accurately.
   - `POST /api/v1/incidents` validates non-empty title and severity in `("P1","P2","P3")` (`422` otherwise).
   - State transitions, escalations, and audit logs survive `SIGTERM` + server restart.
5. **React 19 Evolution UI (`frontend/`)**:
   - Support `?tier=` filter synchronized with `window.history.replaceState`, batch incident selection + `Escalate Selected` UI button with clear error banner on `409`, single-incident state transition buttons, create incident form, and full persistence on browser reload.

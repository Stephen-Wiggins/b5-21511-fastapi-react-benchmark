import React, { useCallback, useEffect, useState } from "react";

interface Incident {
  id: string;
  title: string;
  severity: string;
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED";
  owner: string;
  tier: "T1" | "T2" | "T3";
  escalation_count: number;
}

const getApiBase = () => (window as any).__API_BASE__ || (import.meta as any).env?.VITE_API_BASE || "";

export default function App() {
  const sp = new URLSearchParams(window.location.search);
  const [tierFilter, setTierFilter] = useState<string>(sp.get("tier") || "ALL");
  const [rows, setRows] = useState<Incident[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [newId, setNewId] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newSeverity, setNewSeverity] = useState("P1");
  const [newOwner, setNewOwner] = useState("carol.sre");

  const load = useCallback(async (tVal: string) => {
    const qs = tVal !== "ALL" ? `?tier=${encodeURIComponent(tVal)}` : "";
    const r = await fetch(`${getApiBase()}/api/v1/incidents${qs}`);
    if (!r.ok) throw new Error("Failed loading incidents");
    const d = await r.json();
    setRows(d.incidents || []);
  }, []);

  useEffect(() => {
    load(tierFilter).catch((e) => setError(String(e)));
  }, [load, tierFilter]);

  const changeTierFilter = (next: string) => {
    setTierFilter(next);
    const u = new URL(window.location.href);
    u.searchParams.delete("tier");
    if (next !== "ALL") u.searchParams.set("tier", next);
    window.history.replaceState({}, "", u.toString());
  };

  const transition = async (id: string, targetStatus: string) => {
    setError(null);
    const r = await fetch(`${getApiBase()}/api/v1/incidents/${encodeURIComponent(id)}/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target_status: targetStatus }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || "Transition rejected");
      return;
    }
    await load(tierFilter);
  };

  const batchEscalate = async (targetTier: "T2" | "T3") => {
    setError(null);
    const r = await fetch(`${getApiBase()}/api/v1/incidents/escalate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incident_ids: selected, target_tier: targetTier }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || "Bulk escalate failed");
      return;
    }
    setSelected([]);
    await load(tierFilter);
  };

  const createInc = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const r = await fetch(`${getApiBase()}/api/v1/incidents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: newId.trim(), title: newTitle.trim(), severity: newSeverity, owner: newOwner.trim(), tier: "T1" }),
    });
    if (!r.ok) {
      const b = await r.json().catch(() => ({}));
      setError(b.detail || "Create rejected");
      return;
    }
    setNewId("");
    setNewTitle("");
    await load(tierFilter);
  };

  return (
    <div>
      <header className="hdr"><strong>IncidentPulse v2 Triage</strong></header>
      <main className="wrap">
        {error && <div className="err" data-testid="ui-error">{error}</div>}
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div className="row">
            <label>Tier Filter:</label>
            <select data-testid="tier-filter" value={tierFilter} onChange={(e) => changeTierFilter(e.target.value)}>
              <option value="ALL">ALL</option>
              <option value="T1">T1</option>
              <option value="T2">T2</option>
              <option value="T3">T3</option>
            </select>
          </div>
          <div className="row">
            <button className="btn" data-testid="escalate-t2-btn" onClick={() => batchEscalate("T2")} disabled={selected.length === 0}>Escalate Selected → T2</button>
            <button className="btn-sec" data-testid="escalate-t3-btn" onClick={() => batchEscalate("T3")} disabled={selected.length === 0}>→ T3</button>
          </div>
        </div>

        <div className="card">
          <table>
            <thead>
              <tr><th>Sel</th><th>ID</th><th>Title</th><th>Severity</th><th>Status</th><th>Tier</th><th>Esc</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-testid={`inc-row-${r.id}`}>
                  <td><input type="checkbox" checked={selected.includes(r.id)} onChange={() => setSelected((s) => s.includes(r.id) ? s.filter((x) => x !== r.id) : [...s, r.id])} /></td>
                  <td>{r.id}</td>
                  <td>{r.title}</td>
                  <td>{r.severity}</td>
                  <td data-testid={`inc-status-${r.id}`}>{r.status}</td>
                  <td data-testid={`inc-tier-${r.id}`}>{r.tier}</td>
                  <td>{r.escalation_count}</td>
                  <td>
                    {r.status === "OPEN" && <button className="btn-sec" data-testid={`ack-btn-${r.id}`} onClick={() => transition(r.id, "ACKNOWLEDGED")}>Acknowledge</button>}
                    {r.status === "ACKNOWLEDGED" && <button className="btn-sec" data-testid={`res-btn-${r.id}`} onClick={() => transition(r.id, "RESOLVED")}>Resolve</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <form className="card row" onSubmit={createInc}>
          <input data-testid="new-inc-id" placeholder="INC-2001" value={newId} onChange={(e) => setNewId(e.target.value)} />
          <input data-testid="new-inc-title" placeholder="Incident summary" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
          <select data-testid="new-inc-sev" value={newSeverity} onChange={(e) => setNewSeverity(e.target.value)}>
            <option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option>
          </select>
          <input data-testid="new-inc-owner" value={newOwner} onChange={(e) => setNewOwner(e.target.value)} />
          <button className="btn" type="submit" data-testid="new-inc-submit">Declare Incident</button>
        </form>
      </main>
    </div>
  );
}

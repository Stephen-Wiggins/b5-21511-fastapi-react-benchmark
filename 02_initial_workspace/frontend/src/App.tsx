import { useEffect, useState } from "react";

const getApiBase = () => (window as any).__API_BASE__ || (import.meta as any).env?.VITE_API_BASE || "";

export default function App() {
  const [rows, setRows] = useState<Array<{ id: string; title: string; status: string }>>([]);
  useEffect(() => {
    fetch(`${getApiBase()}/api/v1/incidents`).then((r) => r.json()).then((d) => setRows(d.incidents || [])).catch(() => {});
  }, []);
  return (
    <div>
      <header className="hdr"><strong>IncidentPulse v1 Starter</strong></header>
      <main className="wrap">
        <div className="card">
          <ul>{rows.map((r) => <li key={r.id}>{r.id} - {r.title} ({r.status})</li>)}</ul>
        </div>
      </main>
    </div>
  );
}

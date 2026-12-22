#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
REF="$ROOT/03_reference_solution"
INIT="$ROOT/02_initial_workspace"
PY_BIN="${PYTHON_BIN:-python3}"

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT

echo "[1/5] Confirm 02_initial_workspace fails verifier..."
set +e
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$INIT" > "$TMP_BASE/init.json" 2>&1
rc_init=$?
set -e
if [ "$rc_init" -eq 0 ]; then
  echo "FAIL: 02_initial_workspace unexpectedly passed"
  exit 1
fi
echo "OK: 02_initial_workspace failed cleanly (rc=$rc_init)"

echo "[2/5] Confirm 03_reference_solution passes 8/8..."
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$REF" > "$TMP_BASE/ref.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("Ref failed", d); process.exit(1); }
console.log(`REF SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/ref.json"

clone_ref() {
  local dst="$1"
  mkdir -p "$dst/backend" "$dst/frontend"
  cp -R "$REF/backend/"* "$dst/backend/"
  cp "$REF/frontend/package.json" "$REF/frontend/package-lock.json" "$REF/frontend/tsconfig.json" "$REF/frontend/vite.config.ts" "$REF/frontend/index.html" "$dst/frontend/"
  cp -R "$REF/frontend/src" "$dst/frontend/"
  if [ -d "$REF/frontend/dist" ]; then cp -R "$REF/frontend/dist" "$dst/frontend/"; fi
  ln -s "$REF/frontend/node_modules" "$dst/frontend/node_modules"
}

run_mutant() {
  local name="$1"
  local expected_fail="$2"
  local mdir="$TMP_BASE/$name"
  clone_ref "$mdir"
  "$PY_BIN" - "$mdir/backend/app.py" "$name" <<'PYEOF'
import sys
fp, kind = sys.argv[1], sys.argv[2]
txt = open(fp).read()
if kind == "mut_drop_v1_rows":
    old = '''        if "tier" not in cols:
            conn.execute("ALTER TABLE incidents ADD COLUMN tier TEXT NOT NULL DEFAULT 'T1'")'''
    new = '''        if "tier" not in cols:
            conn.execute("DROP TABLE incidents")
            conn.execute(
                "CREATE TABLE incidents (id TEXT PRIMARY KEY, title TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')), tier TEXT NOT NULL DEFAULT 'T1', escalation_count INTEGER NOT NULL DEFAULT 0, sla_minutes INTEGER NOT NULL DEFAULT 30, acknowledged_at TEXT)"
            )
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(incidents)").fetchall()}'''
    assert old in txt
    txt = txt.replace(old, new)
elif kind == "mut_allow_resolved_reopen":
    old = '''    "ACKNOWLEDGED": "RESOLVED",
}'''
    assert old in txt
    txt = txt.replace(old, '''    "ACKNOWLEDGED": "RESOLVED",
    "RESOLVED": "OPEN",
}''')
elif kind == "mut_partial_bulk":
    old = '''        for iid in ids:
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
            )'''
    new = '''        updated_list = []
        for iid in ids:
            r = conn.execute("SELECT * FROM incidents WHERE id = ?", (iid,)).fetchone()
            if not r:
                raise HTTPException(status_code=404, detail=f"missing incident {iid}")
            if r["status"] == "RESOLVED":
                conn.execute("COMMIT")
                raise HTTPException(status_code=409, detail=f"cannot escalate resolved incident {iid}")
            conn.execute(
                "UPDATE incidents SET tier = ?, escalation_count = escalation_count + 1, updated_at = datetime('now') WHERE id = ?",
                (req.target_tier, iid),
            )'''
    assert old in txt
    txt = txt.replace(old, new)
open(fp, "w").write(txt)
PYEOF
  if cmp -s "$REF/backend/app.py" "$mdir/backend/app.py"; then
    echo "FAIL: mutant $name made no code change"
    exit 1
  fi
  set +e
  PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$mdir" > "$TMP_BASE/$name.json"
  local rc=$?
  set -e
  if [ "$rc" -ne 1 ]; then
    echo "FAIL: mutant $name exited $rc (expected 1)"
    cat "$TMP_BASE/$name.json"
    exit 1
  fi
  node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const exp = process.argv[2];
const uniqueIds = new Set(d.results.map(r => r.id));
if (d.total !== 8 || d.results.length !== 8 || uniqueIds.size !== 8 || d.passed !== 7) {
  console.error("Bad summary shape:", d); process.exit(1);
}
const failed = d.results.filter(r => !r.ok).map(r => r.id);
if (failed.length !== 1 || failed[0] !== exp) {
  console.error(`Expected ONLY ${exp} to fail, got:`, failed); process.exit(1);
}
console.log(`MUTANT ISOLATION OK (${exp}): total=8 results=8 unique=8 passed=7 failed=[${failed[0]}]`);
' "$TMP_BASE/$name.json" "$expected_fail"
}

echo "[3/5] Verifying 3 isolated single-check mutants..."
run_mutant "mut_drop_v1_rows" "V-01"
run_mutant "mut_allow_resolved_reopen" "V-02"
run_mutant "mut_partial_bulk" "V-03"

echo "[4/5] Verifying distinct valid implementation (SAVEPOINT rollback + 201 create)..."
ALT="$TMP_BASE/alt_valid"
clone_ref "$ALT"
"$PY_BIN" - "$ALT/backend/app.py" <<'PYEOF'
import sys
fp = sys.argv[1]
txt = open(fp).read()
txt = txt.replace('@app.post("/api/v1/incidents")', '@app.post("/api/v1/incidents", status_code=201)')
txt = txt.replace('''        conn.execute("BEGIN IMMEDIATE")
        rows = {}''', '''        conn.execute("BEGIN IMMEDIATE")
        conn.execute("SAVEPOINT sp_bulk")
        rows = {}''')
txt = txt.replace('''conn.execute("ROLLBACK")
                raise HTTPException(status_code=409, detail=f"cannot escalate''', '''conn.execute("ROLLBACK TO SAVEPOINT sp_bulk")
                conn.execute("COMMIT")
                raise HTTPException(status_code=409, detail=f"cannot escalate''')
open(fp, "w").write(txt)
PYEOF
if cmp -s "$REF/backend/app.py" "$ALT/backend/app.py"; then
  echo "FAIL: alt_valid identical to ref"
  exit 1
fi
PYTHON_BIN="$PY_BIN" node "$HERE/verify.mjs" "$ALT" > "$TMP_BASE/alt.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (d.total !== 8 || d.passed !== 8) { console.error("alt_valid failed:", d); process.exit(1); }
console.log(`ALT_VALID SUMMARY: passed=${d.passed}/${d.total}`);
' "$TMP_BASE/alt.json"
echo "[5/5] ALL B5-21511 SELF-TEST CHECKS PASSED!"

---
id: agent-control-plane/retained-acp-job-history
title: Retained ACP job history
kind: guide
authority: descriptive
status: active
visibility: internal
provenance: authored
---

# Retained ACP job history

Praesidium kernel schedules and event hooks own automation. Use
`prae agent schedule status` on the execution node to inspect current
definitions and recent runs. The kernel's `var/state/schedule/runs-24h.json`
contains the rolling run projection.

## Read historical ACP runs

The former ACP jobs database remains on disk under
`~/praesidium/var/db/acp-jobs.db`. It contains job definitions, runs, steps,
event inbox and match records, sink attempts, and managed resource provenance.
The historical records can contain private application data. Inspect a
restricted archive copy. Existing interface bindings and their provenance live
in the separate ACP interface database.

Run this query against an archive to list run metadata. The same query with
`-csv` exports a CSV file.

```bash
sqlite3 -readonly -header -column /path/to/archived/acp-jobs.db <<'SQL'
SELECT j.project_id, j.agent_id, j.slug, r.job_run_id, r.status,
       r.triggered_at, r.completed_at, r.error_code
FROM job_runs AS r JOIN jobs AS j USING (job_id)
ORDER BY r.triggered_at DESC, r.job_run_id;
SQL
```

Before ACP activation, its operator takes a consistent archive using SQLite's
online backup API, checks it with `PRAGMA quick_check`, and records run counts.
The tested helper and filterable export query are in the T-15190 task
artifacts. Keep the source database and existing backups until the owners
approve retention changes. Recover history into a separate scratch location
for investigation. Any prior-runtime redeployment requires ACP and kernel
owners to coordinate execution ownership and producer routing.

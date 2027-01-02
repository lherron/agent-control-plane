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

Find the private backup in the ACP jobs retirement task (T-15190). Run
`prae task get T-15190 --json` and open `live-history-archive.txt` in
`result.artifact_dir`. Use the path on the `archive=` line in the query below.
The former live path `~/praesidium/var/db/acp-jobs.db` may no longer exist.

The archive contains job definitions, runs, steps,
event inbox and match records, sink attempts, and managed resource provenance.
The historical records can contain private application data. Inspect a
restricted archive copy. Existing interface bindings and their provenance live
in the separate ACP interface database.

This query lists every archived run. When the job definition is missing,
`project_id`, `agent_id` and `slug` are null. Use `job_id` to group those runs.
For CSV output, replace `-column` with `-csv` and redirect stdout to a
restricted file.

```bash
sqlite3 -readonly -column -header /path/to/archived/acp-jobs.db <<'SQL'
SELECT j.project_id, j.agent_id, j.slug, r.job_id, r.job_run_id, r.status,
       r.triggered_at, r.completed_at, r.error_code
FROM job_runs AS r LEFT JOIN jobs AS j USING (job_id)
ORDER BY r.triggered_at DESC, r.job_run_id;
SQL
```

During the jobs retirement, the operator archived the database with SQLite's
online backup API, checked it with `PRAGMA quick_check`, and recorded run counts.
The same artifact directory contains `archive-jobs.py` and
`history-runs.sql`. The latter only returns runs with matching job definitions.
Keep any remaining source database and existing backups until the owners
approve retention changes. Recover history into a separate scratch location
for investigation. Any prior-runtime redeployment requires ACP and kernel
owners to coordinate execution ownership and producer routing.

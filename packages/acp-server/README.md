# acp-server

ACP HTTP server for admin state, interfaces, inputs, coordination messages,
runtime/session resolution, deliveries, mobile/dashboard views, and
wrkf-backed workflow task facades.

## Running the server

Start the local dev server with:

```bash
acp-server
```

Environment variables:

- `ACP_WRKQ_DB` or `WRKQ_DB` — canonical wrkq locator; accepts a local path or
  `rpc://` endpoint. `ACP_WRKQ_DB` has precedence.
- `ACP_WRKQ_DB_PATH` or `WRKQ_DB_PATH` — legacy path-only compatibility inputs;
  `rpc://` locators are rejected.
- `ACP_COORD_DB_PATH` — defaults to `/Users/lherron/praesidium/var/db/acp-coordination.db`
- `ACP_INTERFACE_DB_PATH` — defaults to `/Users/lherron/praesidium/var/db/acp-interface.db`
- `ACP_STATE_DB_PATH` — defaults to `/Users/lherron/praesidium/var/db/acp-state.db`
- `ACP_ADMIN_DB_PATH`, `ACP_CONVERSATION_DB_PATH` — optional DB overrides
- `ACP_AGENT_ASSETS_DIR` — defaults to `/Users/lherron/praesidium/var/state/acp-server/assets/agents`
- `ACP_HOST` — comma-separated bind host list; defaults to `127.0.0.1`
- `ACP_PORT` — defaults to `18470`
- `ACP_ACTOR` — defaults to `WRKQ_ACTOR` or `acp-server`
- `WRKF_BIN` — defaults to `wrkf`
- `WRKF_HOOK_CATALOG` — required wrkf hook catalog path. The launchd server uses the empty
  `config/wrkf-hook-catalog.json`; replace that file to add hooks.
- `ACP_INTERFACE_DISPATCHER_DISPATCH_STALE_TIMEOUT_MS`,
  `ACP_INPUT_QUEUE_STALE_PENDING_RUN_TIMEOUT_MS`, `ACP_INPUT_QUEUE_LEASE_TIMEOUT_MS`
  — how long a dispatch, a pending run and a queue lease may stall before recovery
- `ACP_WRKF_DISABLED` — set `1` or `true` to bypass wrkf startup in local dev/test

The full locator precedence is `--wrkq-db`, `--wrkq-db-path`, `ACP_WRKQ_DB`,
`WRKQ_DB`, `ACP_WRKQ_DB_PATH`, then `WRKQ_DB_PATH`. Both workflow calls and wrkq
store ports use the one shared `@wrkq/client` instance.

Check wrkf availability through the running server:

```bash
curl -sS http://127.0.0.1:18470/v1/wrkf/ping
```

## wrkq read endpoints

These read wrkq through the shared client and change nothing.

- `GET /v1/wrkq/tasks` — task summaries, newest update first. Filters: `project`,
  `path`, `state`, `limit` (100, at most 200), `sort`, `direction`, `recursive`
  and `cursor`.
- `GET /v1/wrkq/tasks/:taskId` — one task with its relations and latest comments
  (`comments`, 5 by default, at most 25).
- `GET /v1/wrkq/projects/:project/timeline` — the project timeline. A fresh read is
  newest first, and `turn.*` entries need `allTypes=true`. To follow it, read once
  with `tail=true` and no cursor, then send that cursor with `tail=true` and
  `waitMs` (at most 25000). A wait can return no entries; continue from the
  returned cursor.

## Workflow endpoints

Use `prae task` and `prae describe task.workflow` for task records and workflow operations.

### Participant runs

- `POST /v1/workflow-participant-runs` — launch or resume a participant run.
  ACP starts a wrkf run, launches HRC through the role-scoped launcher, records
  ACP execution metadata, and binds external HRC identifiers back to wrkf.

  Request body:
  ```json
  {
    "taskId": "T-001",
    "role": "implementer",
    "actor": { "kind": "agent", "id": "larry" },
    "idempotencyKey": "run:launch:v1",
    "sessionRef": {
      "scopeRef": "agent:larry:project:agent-control-plane:task:T-001",
      "laneRef": "main"
    }
  }
  ```
  Response: wrkf/ACP launch result, `201` for a new launch or `200` for replay.

- `POST /v1/workflow-participant-runs/:runId/complete` — complete a participant
  run through wrkf `run.finish`.

  Request body:
  ```json
  {
    "summary": "All tests passing"
  }
  ```

- `POST /v1/workflow-participant-runs/:runId/fail` — fail a participant run
  through wrkf `run.fail`.

  Request body:
  ```json
  {
    "reason": "Compilation error in module X",
    "classification": "build_failure"
  }
  ```

### Supervisor runs, actions, patch proposals, and context compilation

The ACP-authoritative supervisor-run, action, patch-proposal, and context
compilation route families were removed in W6a (Phase 6 of the Canonical
Workflow Refactor) as the task lifecycle moved to wrkf authority. Legacy preset
promotion, transition listing, and `toPhase` task mutation routes were removed
earlier as breaking changes.

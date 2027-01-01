# Capabilities and learning

## Sub-features

Capability host/catalog routing.

Source anchors (repo-relative): packages/acp-capability-host/src; scripts/e2e/cap-acp/smoke.sh. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `package:acp-capability-host`

## How to get to it

Inspect `bun scripts/discover-acp.ts packages acp-capability-host`.

## Driving it

Capability smoke currently requires sibling semantic-capabilities tools; its live recipe is excluded from this task.

## Gotchas

`e2e-cap-acp-real` enqueues real HRC work; never run it for scratch-only verification.

## Proven when

Installed catalog routing remains undriven without isolated catalog server and trace provenance.

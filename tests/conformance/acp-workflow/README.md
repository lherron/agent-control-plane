# ACP Workflow Conformance Suite

Run `bun test tests/conformance/acp-workflow` to exercise the in-memory
`acp-core` workflow kernel.

- [Flow preset scenarios](../../../scenarios/flow-presets/README.md) cover the
  hotfix separation-of-duties and vendor and customer waiting flows. The checked
  scenario fixtures define the expected states, effect intents and refusals.
- [Evidence provenance](evidence-provenance.test.ts) checks that inline
  transition evidence records its author, role and run, and that the transition
  records only the caller-selected evidence references.
- [Participant runtime](participant-runtime.conformance.test.ts) checks run
  lifecycle states and recompilation of participant context on resume.

This kernel serves tests and learning traces only. The live participant run
routes delegate to wrkf; see the
[server README](../../../packages/acp-server/README.md#workflow-endpoints).

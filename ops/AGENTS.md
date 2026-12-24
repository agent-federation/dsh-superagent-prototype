# Operational documentation

This directory holds the contracts, examples and runbooks that an operator or a CI pipeline outside this repository
follows. The design and capability records live in [`../docs/`](../docs/README.md).

- Numbers here are stable identifiers of their own and are **not** part of the `docs/` sequence. The invocation
  contract is numbered after the design record it serves, [`docs/016-reviewer-workflow.md`](../docs/016-reviewer-workflow.md):
  that record remains the normative status source, and this directory carries the operational contract.
- `examples/*.yml` are documentation examples, not live workflows. Nothing under `.github/workflows` reads them and the
  action-pin guard does not scan this directory; a test holds an example to the same pin policy as the live workflows.

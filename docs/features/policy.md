# Policy and admission

A Trigger does not start work by itself. The Policy gate decides whether a message may be a request at all, then an Eval decides whether it starts, continues or stops work. An accept creates a Ticket with a Mandate that records why the work is allowed and how far it may go.

**Status:** `Implemented` (local authorization). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## The path of a message

1. **Source intake.** The Source drops out-of-scope messages and its own bot's messages before the domain sees them ([Sources](sources.md)).
2. **Gate.** The Policy gate (`settingsPolicy(settings, sources).gate`, whose interface is `Policy.gate`) checks the Source scope, the allowed list, the admission table, the bot list and the accept mode. It classifies the message as **explicit**, **inferred** or **not admitted** ([002 Authorization](../002-authorization.md)).
3. **Route or Eval.** An explicit candidate is routed by the Main Session with `orchestrator_route` (accept, attach, stop or ignore). An inferred candidate needs an assessment: a positive assessment that matches at least one enabled rule accepts it, and otherwise the Decision is ignore or stop. The accept mode decides whether a positive inferred assessment is applied, recorded as "would accept", or not admitted at all.
4. **Ticket and Mandate.** An accept creates a Ticket whose Mandate holds the Policy version, the scope, the strength, the matched rules, the sender and how the Source received the Trigger. The Mandate is immutable; wider scope means a new Ticket.
5. **Revalidation.** A Policy change discards running Evals and notifies live Tickets. It does not revoke a live Mandate immediately; an ended Ticket is revalidated against the current Policy before it resumes.

## Explicit and inferred

| Strength | Typical cases |
|---|---|
| Explicit | A person on the allowed list addresses the agent, or follows up on a Thread that already has a Ticket; an admission cell set to explicit. |
| Inferred | An unlisted person follows up on a Thread with a Ticket; an admission cell set to inferred; a bot on the bot list that addresses the agent or posts where the Source receives every message. |
| Not admitted | Any other bot message, every ignored admission cell, and every inferred case in `off` mode. |

The admission table has one row per receiving scope (a Feishu chat, a GitHub scope such as new Issues, pull requests, comments or default-branch CI) and up to three cells: on the list without addressing the agent, not on the list while addressing it, and not on the list without addressing it. The cells are part of the Policy version.

## Accept modes

| Mode | Effect |
|---|---|
| `off` | Nothing inferred becomes a candidate. |
| `observe` (default) | Inferred candidates are assessed, but a positive result is recorded as "would accept" and nothing is accepted. |
| `auto` | A positive assessment of an inferred candidate accepts it. |

Explicit requests work in every mode. Start in `observe`, review the recorded Decisions, then switch to `auto` when the rules are right. A positive assessment must match at least one enabled rule; a rule names the process and communication requirements the Executor receives for that Ticket.

## How to configure it

The panel's **Settings → Eval** group edits the Policy version and rules, each Source's allowed list, membership sync, admission table and bot list. The accept mode, timeout and assessment model are in the same group. A save that changes the Policy returns a new version and discards running Evals. The management API exposes the same blocks for an operator credential ([Management API](management-api.md)).

## Policy compiler

The rules can also be written as one Markdown document and compiled into a **proposal**, which a person reviews before anything
changes. The compiler is deterministic and pure, and the CLI makes no network call and writes no settings. This is Slice 1 of the
policy compiler: rules only, nothing applied ([022 Deterministic Markdown policy compiler](../022-policy-compiler.md)).

```
node scripts/compile-policy.ts --input policy.md --output policy.proposal.json [--current settings.json] [--disable]
```

| Part | Meaning |
|---|---|
| `## Policy` | The document's first line; its section holds `<!-- policy-compiler: 1 -->`. |
| `## <rule-id> — <rule-name>` | One section per rule. The id must satisfy `RuleIdSchema`; the name is the rule's name. |
| `<!-- clause: P-1 -->` | Binds a policy clause to the rule; a rule section needs at least one. |
| First paragraph | The rule's `instruction`. Nothing else may follow it in the section. |
| `## Out of scope` | A final list of the clauses the document deliberately excludes: `- P-3 — reason`. |
| `--current` | The rules to diff against: `{ "rules": [...] }` or a settings file; without it every rule reads `added`. |
| `--disable` | Propose every rule disabled; the default proposes them enabled. |

The proposal is the canonical JSON the CLI writes: `source` (path, `sha256` digest and byte count of the document), `compiler`
(name and version), `rules` (settings-rule fields only, so each parses with `RuleSchema`), `coverage` (every clause to a rule id
or `out_of_scope`) and `diff` (a per-rule summary and a unified diff against `--current`).

- **Applied by nobody.** The proposal is a file. Saving it is the panel's **Settings → Eval** group or the management API, as
  before ([Management API](management-api.md)).
- **Refused whole.** Any diagnostic — an invalid id, a duplicate id or clause, an empty or over-long instruction, a rule without a
  clause marker, an unsupported heading or prose — refuses the document: exit status `1`, every finding with its line and code on
  stderr, and no output file written or touched.
- **Coverage is checked.** A document declares its clauses with rule markers and the `Out of scope` list; each clause maps once,
  and a clause bound twice is refused.
- **Not in this slice.** No settings write, no model, no PDF or OCR, no admission table, allowlist or accept-mode change, and no
  panel UI.
- **Evidence.** [`tests/policy-compile.spec.ts`](../../tests/policy-compile.spec.ts) and
  [`tests/policy-compile-cli.spec.ts`](../../tests/policy-compile-cli.spec.ts), with the fixtures under
  [`tests/fixtures/policy/`](../../tests/fixtures/policy/sample-policy.md).

## Limits

- This is **local authorization**, not a federation delegation. The Mandate has no federation issuer, expiry or per-action revocation; a Policy change is delivered to a live Ticket rather than enforced on every action ([012 Federation boundary](../012-federation-boundary.md)).
- Identities are per Source. A GitHub login, a Feishu user and a Telegram user are never mapped to one authorization subject; a cross-Source mapping is prompt text ([001 Domain model](../001-domain.md)).
- An automated reviewer using an ordinary account counts as a person to the host. Team prompt text must identify such accounts as automated reviewers ([002 Authorization](../002-authorization.md)).
- The assessment is a model judgement, not a host permission. A prompt-injected Main Session can still use its in-process `orchestrator_*` tools; the mutation guard is a separate check ([Management API](management-api.md)).
- A weakened admission cell or a removed admission label stops future admission; it does not immediately stop an open Ticket.

## Evidence

- `src/policy.ts`, `src/admission.ts`, `src/core/evals.ts` — the gate, the admission table and the Decision path.
- `tests/policy.spec.ts`, `tests/tools.spec.ts` — strengths, accept modes, Mandate revalidation and enforcement.
- [002 Authorization](../002-authorization.md) — the rules and the admission table.
- [003 Execution](../003-execution.md) — what a Mandate becomes once an Executor runs the Ticket.

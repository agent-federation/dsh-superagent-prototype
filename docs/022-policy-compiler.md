# 022 Deterministic Markdown policy compiler

**Status: Slice 1, implemented as a compiler and a proposal only.** A Markdown policy document compiles into a canonical JSON
**proposal** for `Settings.policy.rules`. Nothing saves it: no settings write, no model, no admission table, no panel UI, no
allowlist or accept-mode change. These are the Slice 1 limits of [#237](https://github.com/agent-federation/dsh-superagent-prototype/issues/237)
and they are deliberate, not missing pieces.

## 1. What this slice is

| Is | Is not |
|---|---|
| A pure compiler: `compilePolicy(bytes, path, currentRules)` in [`src/policy-compile.ts`](../src/policy-compile.ts) returns a frozen-by-convention proposal or a refusal, and writes nothing. | A settings writer. It never calls `Settings.save`, a management API route or the mutation guard. |
| A proposal a person reviews: the rules, every clause's target, a diff against the current rules, and the source's digest. | An applied change. Applying it stays the operator's existing path ([Policy and admission](features/policy.md), [Management API](010-management-api.md)). |
| Deterministic: equal document bytes and equal current rules give byte-identical proposal JSON. | Model-assisted. No model reads the document; unknown structures are refused, never guessed at. |

## 2. The document format

A document is UTF-8 Markdown with LF or CRLF line endings and this shape, and nothing else:

````md
## Policy

<!-- policy-compiler: 1 -->

## <rule-id> — <rule-name>

<!-- clause: <CLAUSE-ID> -->

<the rule's instruction: one paragraph>

## <next-rule-id> — <next-rule-name>

<!-- clause: <CLAUSE-ID> -->

<the next rule's instruction>

## Out of scope

- <CLAUSE-ID> — <reason>
- <CLAUSE-ID>
````

| Construct | Rule |
|---|---|
| Title | The document's **first line** is `## Policy`. It appears once. Nothing precedes it. |
| Format version | The title's section holds exactly one `<!-- policy-compiler: 1 -->`. Any other version is refused: a compiler reads only the format it documents. |
| Rule heading | `## <rule-id> — <rule-name>`: one em dash (U+2014) between the id and the name, with spaces. A heading without the dash is a rule with no name and is refused. |
| Rule id | Must satisfy `RuleIdSchema` ([`src/policy.ts`](../src/policy.ts)): 1–80 letters, digits, `_` or `-`. The rule id becomes the settings rule `id`. |
| Rule name | The text after the dash, trimmed; 1–100 characters (`LIMITS.ruleName`). It becomes the settings rule `name`. |
| Instruction | The rule section's **first paragraph** after its marker lines and comments: its non-blank lines up to the first blank line, trimmed and joined with one space. It becomes the settings rule `instruction`; 1–2000 characters (`LIMITS.ruleInstruction`). |
| Clause marker | `<!-- clause: <CLAUSE-ID> -->`, one or more in a rule section. Each binds that clause id to the rule. A rule section needs at least one. |
| Clause id | Capitals, digits and hyphens in groups, such as `P-1`, `VIS-2`, `D-10`. |
| Out of scope | An optional final `## Out of scope` section listing the clauses the document deliberately excludes, one per line: `- <CLAUSE-ID>` or `- <CLAUSE-ID> — <reason>`. |
| Comments | A line that is one HTML comment (`<!-- ... -->`) is ignored wherever it stands, except the two markers above, which are read. |
| Fenced code | Lines inside a fenced block (``` or ~~~) are not parsed as structure, and a fenced block in a rule section is outside its instruction: it is refused as content the rule section may not hold. |
| Everything else | Any other heading, any prose in the title's section, any prose past a rule's instruction paragraph, any unclosed fence, and any line that matches no listed construct is a diagnostic. |

The format is closed on purpose: a construct this compiler does not read would otherwise be dropped silently, so a policy
would lose a clause on its way to being a rule list.

## 3. Coverage: every clause is mapped or excluded

The document's clauses are everything it declares: the clause ids bound by rule markers and the ids listed under
`## Out of scope`. The proposal's `coverage` names each one exactly once, with its target:

- a rule id, for a clause a rule section binds;
- the string `out_of_scope`, for a clause the exclusion list names.

A clause that appears twice is refused: two rule sections binding one clause, a rule section and the exclusion list both naming
it, or the exclusion list naming it twice. A **rule section without any clause marker** is refused for the same reason in the
other direction — it would add a rule no clause of the document asks for. The `Out of scope` section is optional; when it is
absent, the document simply excludes nothing and each of its rules must bind its own clause, so an uncovered clause cannot be
dropped without a diagnostic.

## 4. The proposal

`proposalText(proposal)` is the canonical JSON a reviewer reads and the CLI writes. Its members:

| Member | Meaning |
|---|---|
| `formatVersion` | `"1"`, the format this document declares. |
| `compiler` | `{ "name": "markdown-policy-compiler", "version": "1.0.0" }`. A reader pins both. |
| `source` | `{ path, digest, bytes }`: the path the CLI was given resolved, `sha256:<hex>` over the document's exact bytes, and their count. |
| `rules` | The proposed settings rules, sorted by id: `{ id, name, enabled, instruction }` — exactly the strict `RuleSchema` fields, nothing else. |
| `coverage` | Every clause with its target and the line that declared it, sorted by clause id (`P-2` before `P-10`). |
| `diff` | `{ changes, text, digest }`: one entry per rule id (`added`, `removed`, `changed`, `unchanged`), the unified diff text of the current rules against the proposal, and `sha256:` over that text. |
| `diagnostics` | Always `[]` in a written proposal: a document with any diagnostic is refused and no proposal exists. |

Ordering is fixed — rules and clauses sorted by id, ids compared numerically by group — so two runs over equal inputs give equal
files, whatever the document's rule order. The digest covers the document's bytes: the same text saved with CRLF line endings
compiles to the same rules but a different `source.digest`, and the proposal that differs only in `source.path` is the same
proposal about another file.

The diff's current side keeps the order `Settings.policy.rules` holds, so a reviewer reads the change the operator would save; its
proposed side is the proposal's canonical order. Rules are compared line by line as `id: enabled|disabled name: instruction`.

## 5. Refusals

Any diagnostic refuses the whole document: `compilePolicy` returns `proposal: null` and every finding, and the CLI writes no
proposal. Diagnostics carry a stable `code`, the 1-based `line` (0 for a finding about the whole run) and English text.

| Code | Refused when |
|---|---|
| `title` | The document has no `## Policy` first line, or more than one. |
| `format-version` | The title's section holds no `<!-- policy-compiler: 1 -->`, holds more than one, or declares another version. |
| `rule-id` | A rule heading's id does not satisfy `RuleIdSchema`. The message names the schema. |
| `rule-name` | A rule heading has no name after the dash, or a name longer than `LIMITS.ruleName`. |
| `duplicate-rule-id` | The same rule id heads two sections. |
| `rule-without-clause` | A rule section holds no clause marker. |
| `instruction` | A rule section has no instruction paragraph, or one longer than `LIMITS.ruleInstruction`. |
| `clause-marker` | A clause marker's id is not a clause id. |
| `duplicate-clause` | A clause is bound or excluded twice. |
| `out-of-scope-line` | An `## Out of scope` line is neither `- <CLAUSE-ID>` nor `- <CLAUSE-ID> — <reason>`. |
| `out-of-scope-order` | `## Out of scope` is not the document's last heading, or there is more than one. |
| `unknown-construct` | An unsupported heading, prose outside the title's format marker, prose past a rule's instruction, or content outside any section. |
| `unclosed-code-fence` | A fenced block opens and never closes. |
| `current-rules` | The rules given as the current `Settings.policy.rules` are not a `RuleSchema` list or repeat an id, so no diff can be trusted. |

## 6. The CLI

```
node scripts/compile-policy.ts --input <policy.md> --output <proposal.json> [--current <rules.json>] [--disable]
```

- `--input`: the Markdown policy document to compile.
- `--output`: the one proposal JSON file it writes.
- `--current`: the current `Settings.policy.rules` to diff against — `{ "rules": [...] }` or a whole settings file with
  `"policy": { "rules": [...] }`. Without it the diff is against no rules, so every rule reads `added`.
- `--disable`: propose every rule with `enabled: false`. Without it every rule is proposed enabled; both values are valid
  settings values, and disabled rules still parse with `RuleSchema`.

Exit status: `0` a proposal was written; `1` the document was refused (every diagnostic on stderr, naming
`<input>:<line>: <code>: <message>`, then the count; no output file is written or touched); `2` a bad invocation, an unreadable
input or current-rules file, or an output that cannot be written.

The CLI reads its input files, writes exactly one file and makes no network call of any kind: no settings read through the
management API, no `Settings.save`, no model. It imports no HTTP client and no settings module, and a test runs it as a process
under a preload that throws on every outgoing connection and asserts that none was attempted. Node runs the TypeScript directly
(its built-in type stripping), as the other scripts here are run, so the command needs no build.

## 7. Evidence

- [`src/policy-compile.ts`](../src/policy-compile.ts) — the compiler, the proposal types and the strict proposal schema
  (`isPolicyProposal`).
- [`scripts/compile-policy.ts`](../scripts/compile-policy.ts) — the CLI: file in, proposal out, exit statuses.
- [`tests/fixtures/policy/sample-policy.md`](../tests/fixtures/policy/sample-policy.md) — a policy that compiles into rules which
  parse with `RuleSchema`; [`broken-policy.md`](../tests/fixtures/policy/broken-policy.md) — a document that is refused for
  seven findings at once.
- [`tests/policy-compile.spec.ts`](../tests/policy-compile.spec.ts) — the valid document, each refusal, digest stability,
  determinism and the compiler's purity.
- [`tests/policy-compile-cli.spec.ts`](../tests/policy-compile-cli.spec.ts) — the CLI's statuses, an untouched output on a
  refusal, and the no-network run.

## 8. Limits, and what comes later

- **No application.** A proposal is a file for a person to read. Applying it — through the panel's **Settings → Eval** group or
  the management API — is the operator's path and is unchanged by this slice ([Policy and admission](features/policy.md),
  [Management API](010-management-api.md)).
- **Rules only.** A document describes `Settings.policy.rules`. Sources, allowed lists, admission cells and the accept mode are
  not part of its format.
- **No model, no PDF or OCR.** The document is UTF-8 Markdown, read literally.
- **The proposal is not a settings value.** It carries the rules a save would write, not a full settings block; a later slice
  would define how an accepted proposal is applied, with its own authorization.

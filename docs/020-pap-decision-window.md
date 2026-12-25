# 020 PAP adapter and independent-verifier receipt

**Status: Implemented** as a CLI and receipt. No UI, no automatic posting and no trust decision.

This record describes the smallest honest bridge between this deployment's local decision records and the federation's
assurance format that [012 Federation boundary](012-federation-boundary.md) leaves open: one decision window is packed into a
**Portable Assurance Package (PAP) v0.1** package, the **pinned external `pap` verifier** reads it offline, and the result is a
**receipt** with one entry per check. It builds on the decision export of [013 Decision export contract](013-decision-export-contract.md)
and the operator-signed audit checkpoints of [010 Management API](010-management-api.md).

## 1. What this adapter is, and what it is not

- It **is** a producer: it writes the package's manifest, its payload files and its claims, and it takes its own digest of the
  decision window.
- It **is not** a verifier. It never decides that a package is good. It runs the pinned `pap` CLI as a subprocess, reads exactly
  one JSON report and turns that report into a receipt.
- It **imports nothing** from `@agent-federation/pap-verifier`, from `pap-verifier`'s producer or from any federation package,
  and it adds no runtime dependency. The PAP primitives it needs (canonical JSON, domain-separated digests, the record framing and
  the duplicate-member refusal) are reimplemented from the RFC in [`src/pap/format.ts`](../src/pap/format.ts).
- It does **not** make local records tamper-evident. A same-UID Worker can still change the SQLite store and the audit trail
  before a window is read; the package fixes what was read, not what was true ([012](012-federation-boundary.md) section 7,
  prerequisite 8).

## 2. The package

One decision window becomes one directory, in the layout of PAP RFC section 4.2, with `papVersion: "0.1"`:

```text
assurance-package.json                          the manifest (canonical JSON)
artifacts/decision-window.evidence.json         the packed evidence document (canonical JSON)
inputs/decision-window.jsonl                    the export lines, exactly as the endpoint returned them
sources/management-audit-checkpoint.jsonl       the operator's audit checkpoint
```

| Package part | Host source | PAP role | What the verifier can check |
| --- | --- | --- | --- |
| Decision records | `GET /orchestrator/api/decisions/export` | input (`normalization: "lf"`, per-file and set digest) | the bytes are the ones declared, and their LF-normalized form is the declared set digest |
| Packed evidence | built here from the window, the Policy claim, the checkpoint and the identities | artifact | artifact digest and byte count |
| Policy claim | the `policy`, `eval` and `sources` settings blocks of the current settings snapshot | extension `io.dsh-superagent.decision-window` (non-critical) | nothing: the verifier reports it as an ignored extension, which is honest (see section 6) |
| Audit checkpoint | the operator's checkpoint file, through `parseCheckpoint` | embedded source | source digest and availability |
| Runtime identity | this deployment's producer, DSH and Node versions | `package.producer` and the extension | nothing |
| Release identity | the running `dsh-runtime-release.json`, read by `parseManifestText` | the extension, and `subject.revision` is not used | nothing beyond the artifact digest that covers it |
| Producer claims | a `build.normalizedInputDigest` and the extension | producer claims (never results) | the set digest is recomputed |

The package asks for **one** check: `pap.check.digest-integrity/1`. The other two v0.1 checks need `claims/provenance.json` and
`claims/relations.json`, and this host has nothing honest to put in either; a check asked for without its claim is
`NOT_EVALUATED`, never a pass (RFC 8.1). A package that declared them would produce an `INCOMPLETE` receipt for a reason that
says nothing about the window.

### 2.1 The canonical digest

- **`packageIdentity`** is PAP's: `H("pap.package.v1", JCS(manifest))` (RFC 5.3). Every file is written in RFC 8785 canonical
  form, so the same window and the same producer facts give the same bytes and the same identity. `package.createdAt` is inside
  the manifest and therefore inside the identity by design; it is the one value a caller chooses.
- **The decision-window digest** is this host's:
  `H("io.dsh-superagent.decision-window:v1", JCS({since, until, records}))` over the exact export lines. It changes when a line
  is changed, dropped, added or reordered, and the receipt reports it beside the package identity so a reader can tie the PAP
  package back to a window of the export.
- **The Policy digest** is this host's: `H("io.dsh-superagent.policy:v1", JCS({policy, eval, sources}))` over the settings blocks
  the host's `policyVersion` covers, with the version the window's Decisions carry. Both are producer claims, and the package
  refuses a digest that does not match what it would pack.

## 3. The verifier boundary

`PAP_VERIFIER` names the installed verifier: an absolute path (or `~/…`) to an executable, to the package's
`dist/node-entry.js`, or to the package directory. A relative path is refused; the host's working directory is not a place a
trust pin may come from. The adapter:

1. resolves the file and hashes its **exact bytes** for the receipt's artifact digest;
2. runs `<verifier> --version` and reads the `implementationDigest` line it prints;
3. compares both against the operator's pin (`--pin-artifact`, `--pin-implementation`, `--pin-version`), and refuses on any
   difference. At least one pin is required: an empty pin is the closed refusal `verifier_identity_unpinned`, never “whatever
   executable happens to be installed”;
4. runs `verify PACKAGE --format json [--now …]` in a child process with an environment that **drops every credential-shaped
   variable** (anything matching `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `API_KEY`, `PRIVATE_KEY`, `COOKIE` or `AUTH`) and
   carries only `PATH`, `HOME`, `TZ`, `LC_ALL`, `LANG` and `TMPDIR`;
5. reads exactly one strict JSON document and the exit code, and refuses exit 64, 70 and 74, which the CLI contract says carry no
   report;
6. refuses a report whose verdict disagrees with its exit code (RFC 9.7), whose package identity is not the one it submitted,
   whose checks are not the ones the package declared, or whose declared required check has no reported result. A missing
   required check is a refusal, not a `NOT_EVALUATED` receipt.

A missing, unpinned, mismatched or unusable verifier is a **closed refusal**: no receipt is produced and nothing is printed as a
verdict.

The pin this slice was developed against is `@agent-federation/pap-verifier@0.1.0`, whose registry `shasum` is
`71110df605318c5de73b39d2522645c4f455f48f` and whose `dist/node-entry.js` in that package reports
`implementationDigest: sha256:a27a2f50ed331aede49e5f282cd2baa30ff5ebc5c6583a07c60ac81632cb556b`. The artifact digest the receipt
reports is the SHA-256 of the file that runs (`dist/node-entry.js`), not the tarball's; a deployment that wants the tarball's
digest recorded as well records it in its own pin notes, because the adapter only claims what it hashed.

## 4. The receipt

One receipt per verified window, written as canonical JSON beside the packages and printed by the CLI:

| Field | Meaning |
| --- | --- |
| `verdict`, `exitCode` | the verifier's verdict and the status it exited with, which must agree |
| `checks[]` | one entry per declared check: `checkId`, the verifier's `outcome`, `required`, and the check's diagnostic codes and severities |
| `package.id`, `package.identity` | the operator's label, and PAP's `packageIdentity` as the verifier computed it |
| `verifier.command`, `.version`, `.implementationDigest`, `.artifactPath`, `.artifactDigest` | what ran, its own identity, and the SHA-256 of the file that ran |
| `decisionWindow.digest`, `.since`, `.until`, `.records` | this host's window digest and what it covered |
| `coverage.full`, `coverage.dimensions`, `coverage.limitations` | whether the verifier covered the package fully, every dimension's own status, and its limitation codes |
| `verificationRecordIdentity` | PAP's identity of one verification record (RFC 5.9) |
| `receiptSignature` | optional Ed25519 signature over the receipt body, added when the receipt is written |
| `evaluatedAt`, `recordedAt` | the verifier's clock and this host's, kept apart |
| `limits` | the statement of section 5, repeated in every receipt |

There is no boolean-only verdict: a caller reading the receipt sees the verdict, every check and every dimension status.
When a receipt is written, the adapter creates a host-local Ed25519 key beside the receipts
(`.pap-receipt-key.json`, mode 0600) and signs the canonical receipt body. The receipt carries the public key and key id; a
consumer that pins that public key can tell a receipt produced by this host from a hand-written JSON document. A consumer must
reject an unsigned receipt; the signature is tamper evidence, not remote attestation: a compromised host can replace both the key
and the receipt. The independent check installs the verifier from npm, whose registry is a trust root this deployment does not own;
the artifact SHA-256 pin, not npm alone, is what the adapter checks.

## 5. What a PASS proves, and what it does not

A `PASS` **proves** that the pinned PAP v0.1.0 verifier read this package's manifest, recomputed every declared digest — the
packed evidence, the export lines and the audit checkpoint — and found each one equal to what the manifest declares, with full
coverage of the checks the package asks for. It also fixes the package identity, the verifier build and the window digest, so a
second reader can tell whether it is looking at the same evidence and the same verifier.

A `PASS` **does not** prove, and must never be read as:

- **truth or correctness**: that the decisions in the window were right, fair or well-reasoned;
- **authorization**: that anyone may act on them, or that the package grants a permission;
- **authorship or trust**: that this deployment produced the package, or that the verifier, its build or its operator is trusted —
  there is no signature in this slice, and PAP's trust dimensions are `NOT_EVALUATED` without a trust policy;
- **authenticity of the sources**: that the audit checkpoint was signed by the operator's key, or that the GitHub/Feishu content
  behind a decision is authentic. The checkpoint is carried as an embedded source whose digest is checked; its signature is not;
- **a source-quote or relation check**: those checks are not asked for, so nothing in the receipt speaks to quotes or to an
  entity/relation graph;
- **tamper evidence of the local store**: the package fixes what was read, and a same-UID Worker can change what is read next time;
- **freshness or completeness**: that the window is the window a person wanted, that nothing outside it matters, or when it was
  verified.

The receipt ends with this statement in its own words, and the CLI writes it to stdout rather than to a log.

## 6. The one reading of the format this slice takes

The RFC's core schema is strict, and its two open places are `audit` and `mandate.basis` in the decision export — neither is a
PAP field. This producer therefore keeps every host-specific value in one non-critical extension,
`io.dsh-superagent.decision-window` (`version: "1"`, `critical: false`), and in the packed artifact, so a verifier that does not
know this host reports the extension as ignored rather than refusing the package. The consequence is stated plainly: **the
verifier checks that the Policy claim, the release identity and the runtime identity are the bytes that were packed; it does not
interpret them**, and the receipt's check list does not pretend otherwise. A future PAP profile that defines a Policy or a
runtime identity as a checkable dimension is where that would change, and it is a format decision this slice does not make.

## 7. Using it

```sh
export PAP_VERIFIER=/opt/pap-verifier/package/dist/node-entry.js
export PAP_VERIFIER_SHA256=$(sha256sum "$PAP_VERIFIER" | cut -d' ' -f1)

node scripts/pap-decision-window.ts \
  --state-dir /srv/dsh-superagent/state \
  --checkpoints /ops/audit/checkpoints.jsonl \
  --release /srv/dsh-superagent/dsh-runtime-release.json \
  --since 2026-12-01T00:00:00.000Z --until 2027-01-01T00:00:00.000Z \
  --work-dir /srv/dsh-superagent/pap/packages \
  --receipts /srv/dsh-superagent/pap/receipts \
  --now 2026-12-25T00:00:00Z \
  --pin-artifact "$PAP_VERIFIER_SHA256"
```

Exit status: `0` a receipt with verdict `PASS`; `1` a receipt with another verdict (the verifier's own result); `2` a wrong
invocation or an unreadable window; `3` a refusal before any receipt existed. A refusal prints its code and says that nothing was
verified.

The CLI reads the export with the instance's management credential as the service principal — the same token rules, media-type
check and record validation as [`scripts/decision-export-consumer.ts`](../scripts/decision-export-consumer.ts) — reads the
current settings snapshot from the instance's SQLite store through a read-only connection, reads the operator's checkpoint file
through the audit chain's own `parseCheckpoint`, and reads the release manifest through the release reader. Nothing is stored in
the instance: the packages and receipts go where the operator points them, and the same directory is readable offline.

## 8. Tests

| Test | Covers |
| --- | --- |
| [`tests/pap-adapter.spec.ts`](../tests/pap-adapter.spec.ts) | The PAP primitives against the RFC's vectors, packing and its refusals, the verifier boundary against a test double (absent, unpinned, mismatched, no report, another package), the receipt's shape, and five tamper cases over one packed package |
| [`tests/pap-real-verifier.spec.ts`](../tests/pap-real-verifier.spec.ts) | The **independent check**: the pinned artifact verifies the control package, fails on a changed record, Policy digest, artifact, release identity and checkpoint, fails closed on a missing artifact and an unpinned or absent verifier, and is deterministic. Skipped unless `PAP_VERIFIER` and `PAP_VERIFIER_SHA256` are set; CI sets them from the pinned npm release |
| [`tests/pap-window-cli.spec.ts`](../tests/pap-window-cli.spec.ts) | The export read through a loopback stub and the consumer contract, the settings snapshot, the release identity, the CLI's exit codes and the report text |

A skipped real-verifier test is not the independent check. The test double
([`tests/fixtures/pap/fake-pap.mjs`](../tests/fixtures/pap/fake-pap.mjs)) proves the adapter's mechanics and says so; only the
pinned artifact proves that a package this host writes is one PAP v0.1 accepts.

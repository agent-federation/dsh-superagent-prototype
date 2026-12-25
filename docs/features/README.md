# Capability pages

One page per capability in the [README capability table](../../README.md#what-it-does-today). The table is the status overview; these pages say what the capability does, how to use it, and what it does not do.

**Status vocabulary.** `Implemented` means the behavior exists in host code and has tests here; `Partially implemented` names a missing boundary; `Documented intent` means only prompt or documentation says it; `Planned` means there is no implementation. The README table is canonical: if a page and the table disagree, the table wins and the page is a bug.

| Capability | Status | Page |
|---|---|---|
| GitHub Source (repository mode) | Implemented | [Sources](sources.md#github) |
| GitHub webhook ingress | Partially implemented | [Sources](sources.md#github) |
| Organization scope | Implemented | [Organization scope](organization-scope.md) |
| Feishu Source | Implemented (optional) | [Sources](sources.md#feishu) |
| Telegram Source | Partially implemented | [Sources](sources.md#telegram) |
| Policy and admission | Implemented | [Policy and admission](policy.md) |
| Policy compiler | Implemented | [Policy and admission: policy compiler](policy.md#policy-compiler) |
| Execution | Implemented | [Execution](execution.md) |
| Worker sandbox | Partially implemented | [Execution: worker sandbox](execution.md#worker-sandbox) |
| Reviewer workflow | Implemented (advisory) | [Reviewer workflow](review.md) |
| Panel | Implemented | [Panel](panel.md) |
| Management API | Implemented | [Management API](management-api.md) |
| Decision export | Implemented | [Decision export](decision-export.md) |
| PAP decision-window receipt | Implemented | [Decision export: PAP receipt](decision-export.md#pap-decision-window-receipt) |
| Diagnostics | Implemented (S1, opt-in) | [Diagnostics](diagnostics.md) |
| Prompt packs | Implemented | [Prompt packs](prompt-packs.md) |
| Federation participant | Planned | [Federation participant](federation.md) |

## How these pages relate to the design records

The numbered [design records](../README.md) explain why a boundary is shaped the way it is, including what is deliberately absent. A capability page is the task-oriented entry: it names the behavior, the configuration path, the limits and the evidence, and links the record for the reasoning.

Read a capability page when you want to use or change a feature. Read the design record when you need the full rule, the accepted trade-off or the audit trail. If the two disagree about a fact, the record and the code win; if they disagree about status, the [README table](../../README.md#what-it-does-today) wins.

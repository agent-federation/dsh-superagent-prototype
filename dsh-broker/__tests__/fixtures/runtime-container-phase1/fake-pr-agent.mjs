#!/usr/local/bin/node
// A fake PR-Agent for the phase-1 evidence: a Node script whose interpreter is an absolute path, so it runs from hosts
// and from checkout paths the kernel marks noexec. It records the environment it was handed (the audit, never the run)
// and writes the captured PR-Agent shape, echoing the provider value into the issue text: that echo is the leak that
// `bundle/no-secrets` has to find when the value is supplied to the verifier.
import { writeFileSync } from "node:fs"

const args = process.argv.slice(2)
const output = args[args.indexOf("--json-output") + 1]
if (process.env.PR_AGENT_ENV_RECORD) {
  try {
    writeFileSync(process.env.PR_AGENT_ENV_RECORD, `AUDIT_PATH=${process.env.PR_AGENT_ENV_RECORD}\nOPENAI__KEY=${process.env.OPENAI__KEY ?? "none"}\nCONFIG__MODEL=${process.env.CONFIG__MODEL ?? "none"}\nGITHUB_TOKEN=${process.env.GITHUB_TOKEN ?? "none"}\n`)
  } catch (error) {
    console.error(`the fixture could not record its environment: ${error}`)
  }
}
writeFileSync(output, JSON.stringify({ review: { key_issues_to_review: [{ relevant_file: "src/math.ts", issue_header: "Wrong operator",
  issue_content: `The function divides (provider key in the model echo: ${process.env.OPENAI__KEY ?? "none"})`, start_line: 1, end_line: 1,
  existing_code: "a / b", improved_code: "a + b", confidence: 8 }], security_concerns: "No", risk_level: "medium", relevant_tests: "No" },
usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] } }, null, 1))

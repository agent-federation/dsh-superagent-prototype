/**
 * A single tool call through the production `ToolsService` pipeline. Integration specs that need this shape share it so
 * Sonar's duplication gate sees one call helper rather than one copy per composition.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect } from 'vitest'

/** Returns an executor that sends one tool call for `agent` and asserts exactly one result. */
export function toolExecutor(root: () => Context, prefix = 'call') {
  let sequence = 0
  return async (agent: Agent, name: string, args: unknown) => {
    const result = await root().tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`${prefix}-${++sequence}`), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }
}

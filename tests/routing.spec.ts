/**
 * Task routing: the class the host derives for accepted work, the route a Ticket's worker Session is created from, and the
 * guarantee that a model cannot choose either. The class follows only from `direction.implementation_requested`, which a person's
 * explicit request always sets and which an assessment validates; nothing in `orchestrator_route` or `orchestrator_eval_decide`
 * names a class, so a model describing its work differently cannot move a Ticket to another model.
 */
import { describe, expect, it } from 'vitest'
import { TASK_KINDS, type TaskKind } from '../src/core/index.ts'
import { AssessmentSchema } from '../src/app/assessment.ts'
import { routeForTask, sessionRoute, taskOf, ticketRoute } from '../src/app/routing.ts'
import { ExecutorConfigSchema, SettingsSchema, TaskRoutesSchema, assessmentOutcome } from '../src/policy.ts'
import type { RoleModel, Settings } from '../src/policy.ts'

const fast: RoleModel = { provider: 'zai', model: 'glm-5.3-flash' }
const strong: RoleModel = { provider: 'qwen-token-plan-individual', model: 'qwen4-max', reasoningEffort: 'high' }
const role: RoleModel = { provider: 'main', model: 'worker' }

/** Settings with routing configured for the tests, built through the schemas so the defaults stay the real ones. */
function settings(routing: unknown): Settings {
  return SettingsSchema.parse({ executor: { model: role, routing } })
}

describe('the task class the host derives', () => {
  it('is coding exactly when the settled direction established implementation, and other otherwise', () => {
    expect(taskOf({ implementation_requested: true })).toBe('coding')
    expect(taskOf({ implementation_requested: false })).toBe('other')
    // A Ticket accepted before a direction was recorded, or without one, is not implementation work.
    expect(taskOf(undefined)).toBe('other')
    expect(taskOf(null)).toBe('other')
    expect(taskOf({})).toBe('other')
  })

  it('names four classes and derives only coding and other in this slice', () => {
    expect(TASK_KINDS).toEqual(['coding', 'research', 'review', 'other'])
    const derived = new Set<TaskKind>([taskOf({ implementation_requested: true }), taskOf({ implementation_requested: false })])
    expect([...derived].sort()).toEqual(['coding', 'other'])
  })
})

describe('the route a worker Session is created from', () => {
  const routing = { enabled: true, tasks: { coding: fast, research: strong, review: strong, other: null } }

  it('takes the configured route of the class', () => {
    const configured = settings(routing)
    expect(routeForTask(configured, 'coding')).toEqual(fast)
    expect(routeForTask(configured, 'research')).toEqual(strong)
    expect(routeForTask(configured, 'review')).toEqual(strong)
  })

  it('leaves a class without a route, and every class while routing is off, on the Executor model', () => {
    expect(routeForTask(settings(routing), 'other')).toBeNull()
    const off = settings({ ...routing, enabled: false })
    for (const task of TASK_KINDS) expect(routeForTask(off, task)).toBeNull()
    expect(routeForTask(settings(routing), undefined)).toBeNull()
  })

  it('resolves a Ticket once at acceptance, so its Session is created the same way however settings change later', () => {
    const before = settings(routing)
    expect(ticketRoute(before, { implementation_requested: true })).toEqual({ task: 'coding', route: fast })
    expect(ticketRoute(before, { implementation_requested: false })).toEqual({ task: 'other', route: null })
    // The resolved route is what a later Session uses, even after the class is pointed elsewhere or routing is turned off.
    const later = settings({ enabled: false, tasks: {} })
    expect(sessionRoute(later, { route: fast })).toEqual(fast)
    expect(sessionRoute(settings(routing), { route: fast })).toEqual(fast)
  })

  it('falls back to the Executor model for a Ticket that stored no route', () => {
    const configured = settings(routing)
    expect(sessionRoute(configured, undefined)).toEqual(role)
    expect(sessionRoute(configured, {})).toEqual(role)
    // Nothing configured at all: the role model is null, which DSH reads as its own default.
    expect(sessionRoute(SettingsSchema.parse({}), {})).toBeNull()
  })
})

describe('the routing configuration', () => {
  it('is off with no route until a deployment configures it, so old settings and Tickets behave as before', () => {
    const defaults = ExecutorConfigSchema.parse({ model: role })
    expect(defaults.routing).toEqual({ enabled: false, tasks: { coding: null, research: null, review: null, other: null } })
    // An executor block saved before routing existed still parses, and gains only the defaults.
    expect(ExecutorConfigSchema.parse({ model: role, maxWorkers: 2, directory: '', prepare: '', blockedCommands: [] }))
      .toMatchObject({ maxWorkers: 2, routing: { enabled: false } })
  })

  it('keeps the research and review rows it cannot derive yet, so a deployment may prepare them without effect', () => {
    expect(TaskRoutesSchema.parse({ research: strong })).toEqual({ coding: null, research: strong, review: null, other: null })
    // The rows are validated like any other route even though no host selector fills them.
    expect(() => TaskRoutesSchema.parse({ review: { provider: '', model: 'x' } })).toThrow()
  })

  it('refuses an unknown class and a route without a provider or model', () => {
    expect(() => TaskRoutesSchema.parse({ documenting: fast })).toThrow()
    expect(() => TaskRoutesSchema.parse({ coding: { model: 'x' } })).toThrow()
    expect(() => ExecutorConfigSchema.parse({ routing: { enabled: true, delegates: { research: strong } } })).toThrow()
  })
})

describe('a model cannot choose the class', () => {
  it('accepts no task field from a routing decision or an assessment', () => {
    const route = AssessmentSchema.shape
    expect(Object.keys(route)).not.toContain('task')
    expect(JSON.stringify(AssessmentSchema._zod.toJSONSchema?.() ?? {})).not.toMatch(/"task"/)
  })

  it('ignores a task a model smuggles into an assessment, and derives the class from the direction alone', () => {
    const settings = SettingsSchema.parse({})
    // Every enabled rule needs its own assessment, and an accept matches at least one of them.
    const enabled = settings.policy.rules.filter(rule => rule.enabled)
    const rules = enabled.map((rule, index) => ({ rule_id: rule.id, reason: 'The request asks for the change', matched: index === 0 }))
    const assessment = { decision: 'accept' as const, rule_assessments: rules, direction: { implementation_requested: true, target_basis: 'specified' as const,
      requires_design_decision: false, evidence: 'Asked for a change' }, title: 'Fix the button', scope: 'The button', reason: 'Asked', intent_evidence: 'Fix it',
      // An extra field a model may try: the schema is strict, so the assessment is refused before any class could be read from it.
      task: 'research' }
    expect(AssessmentSchema.safeParse(assessment).success).toBe(false)
    const { task: _smuggled, ...accepted } = assessment
    const outcome = assessmentOutcome(accepted, settings, 'explicit')
    expect(outcome).toMatchObject({ kind: 'accept', direction: { implementation_requested: true } })
    expect(taskOf(outcome.kind === 'accept' ? outcome.direction : undefined)).toBe('coding')
  })

  it('resolves only the class the direction implies, and leaves a reserved class on the role model', () => {
    const configured = settings({ enabled: true, tasks: { coding: fast, research: strong, review: strong } })
    // Only the direction differs here, and only the direction decides the class.
    const coding = ticketRoute(configured, { implementation_requested: true })
    const other = ticketRoute(configured, { implementation_requested: false })
    expect(coding).toEqual({ task: 'coding', route: fast })
    // `other` is reserved: routing may configure it, but the Policy never accepts work that would reach it.
    expect(other).toEqual({ task: 'other', route: null })
    expect(routeForTask(configured, 'other')).toBeNull()
  })

  it('never creates a Ticket for a direction that does not ask for implementation, so other cannot be reached', () => {
    const base = SettingsSchema.parse({})
    const rules = base.policy.rules.filter(rule => rule.enabled).map((rule, index) =>
      ({ rule_id: rule.id, reason: 'The request asks for the change', matched: index === 0 }))
    const assessment = {
      decision: 'accept' as const, rule_assessments: rules, title: 'Answer a question', scope: 'Answer it', reason: 'Asked',
      intent_evidence: 'Answer me', acknowledgement: 'On it',
      direction: { implementation_requested: false, target_basis: 'specified' as const, requires_design_decision: false, evidence: 'Asked for an answer' },
    }
    // A complete-looking accept is still no accept without implementation intent, so no Ticket and no task class of its own.
    expect(assessmentOutcome(assessment, base, 'explicit')).toMatchObject({ kind: 'ignore', reason: { code: 'directionUnsettled' } })
    // An explicit routing decision sets the direction itself, so it always lands on coding.
    expect(taskOf({ implementation_requested: true })).toBe('coding')
  })
})

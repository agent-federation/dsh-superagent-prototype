/**
 * The host's own record of the heads each pull request has been seen at: a monotonic generation per observed head.
 *
 * Commit counts and dates cannot order a pull request's heads: a force-push or rebase can shorten a branch, and two
 * heads need not be comparable at all. So the generation is this host's observation count instead: every head the host
 * reads that it has not seen before gets the next generation of its pull request, and a head keeps the generation it
 * was first seen at. Order is therefore always the host's own view of the pull request's history, never a guess from Git.
 */
import { z } from 'zod'
import type { ReviewRecordStore } from './records.ts'

/** Generations one pull request's ledger keeps; older heads fall out and are no longer ordered against newer ones. */
export const REVIEW_HEAD_LEDGER = 200

/** One pull request's observed heads: the generation of each, and the generation last handed out. */
export const ReviewHeadLedgerSchema = z.strictObject({
  repository: z.string(),
  prNumber: z.number().int().positive(),
  /** The generation of each observed head, in the order it was first seen. */
  heads: z.array(z.strictObject({ headSha: z.string().regex(/^[0-9a-f]{40}$/), baseSha: z.string().regex(/^[0-9a-f]{40}$/), generation: z.number().int().min(1) }))
    .max(REVIEW_HEAD_LEDGER),
  /** The greatest generation handed out so far; it only ever grows. */
  next: z.number().int().min(1),
  updatedAt: z.string(),
})
/** A pull request's head ledger. */
export type ReviewHeadLedger = z.infer<typeof ReviewHeadLedgerSchema>

/** The store operations and key family a ledger needs: one record per pull request. */
export interface HeadLedgerHost<S = never> {
  store: ReviewRecordStore<S> & { get(key: S): unknown; set(key: S, value: unknown): void }
  ledger: (repository: string, prNumber: number) => S
  now?(): string
}

/** Canonical key parts: the repository compares case-insensitively, as everywhere else a review is named. */
const keyOf = (repository: string, prNumber: number): string => `${repository.toLowerCase()}#${prNumber}`

/** Reads one pull request's ledger, or undefined when the host has never seen any of its heads. */
export function readHeadLedger<S>(host: HeadLedgerHost<S>, repository: string, prNumber: number): ReviewHeadLedger | undefined {
  const parsed = ReviewHeadLedgerSchema.safeParse(host.store.get(host.ledger(repository, prNumber)))
  return parsed.success ? parsed.data : undefined
}

/**
 * The generation of the `baseSha..headSha` comparison of a pull request: the one it was first seen at, or the next one.
 *
 * A generation is handed out only for a commit pair this host has not seen, so repeated reads never advance the pull
 * request, and an older pair that reappears keeps its original generation rather than jumping ahead of newer ones. The
 * base is part of the match because a retargeted pull request compares different changes at the same head: it is a new
 * comparison, not a repeat of the one already seen.
 */
export function headGeneration<S>(host: HeadLedgerHost<S>, repository: string, prNumber: number, headSha: string, baseSha: string): number {
  const current = readHeadLedger(host, repository, prNumber)
  const seen = current?.heads.find(head => head.headSha === headSha && head.baseSha === baseSha)
  if (seen && current) return seen.generation
  const generation = current?.next ?? 1
  const heads = [...current?.heads ?? [], { headSha, baseSha, generation }].slice(-REVIEW_HEAD_LEDGER)
  const ledger: ReviewHeadLedger = { repository: repository.toLowerCase(), prNumber, heads, next: generation + 1,
    updatedAt: (host.now ?? (() => new Date().toISOString()))() }
  host.store.set(host.ledger(repository, prNumber), ledger)
  return generation
}

/** Whether `a` and `b` name one ledger: the same pull request, whatever the case of its repository. */
export const sameLedger = (a: { repository: string; prNumber: number }, b: { repository: string; prNumber: number }): boolean =>
  keyOf(a.repository, a.prNumber) === keyOf(b.repository, b.prNumber)

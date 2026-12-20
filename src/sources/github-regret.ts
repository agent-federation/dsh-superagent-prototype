/** Revert commit parsing for GitHub: the pull request references a revert commit message makes, and its regret fact. */
import { z } from 'zod'
import { isoTime, type Regret } from '../core/index.ts'

/** A commit as GitHub's commits API returns the fields revert detection needs. */
export const CommitSchema = z.looseObject({
  sha: z.string(),
  html_url: z.string().nullish(),
  commit: z.looseObject({
    message: z.string(),
    author: z.looseObject({ date: z.string().nullish() }).nullish(),
    committer: z.looseObject({ date: z.string().nullish() }).nullish(),
  }),
})
export type GithubCommit = z.infer<typeof CommitSchema>
/** A pull request named by a commit message. */
export interface PullReference { repository: string; number: number }

const REVERT_START = /^\s*reverts?\b/i
const REVERTS_REFERENCE = /\breverts\s+(?:#\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|https?:\/\/\S+)/i
const PR_URL = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?!\d)/gi
const API_PR_URL = /https?:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls\/(\d+)(?!\d)/gi
const QUALIFIED_REF = /(?<![A-Za-z0-9_.\/-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)(?!\d)/g
const BARE_REF = /#(\d+)(?!\d)/g

/**
 * The pull requests a commit message reverts. A revert commit is one whose message starts with `Revert`/`Reverts`, or
 * states `Reverts #N` (or a qualified reference or pull request link) anywhere. References are deduplicated: a link to a
 * pull request page (web or API), a qualified `owner/name#N`, or a bare `#N` in the commit's repository.
 */
export function revertReferences(message: string, repository: string): PullReference[] {
  if (!REVERT_START.test(message) && !REVERTS_REFERENCE.test(message)) return []
  const found: PullReference[] = []
  const seen = new Set<string>()
  const add = (repo: string, raw: string): void => {
    const number = Number(raw)
    if (!Number.isSafeInteger(number) || number < 1) return
    const id = `${repo.toLowerCase()}#${number}`
    if (seen.has(id)) return
    seen.add(id)
    found.push({ repository: repo, number })
  }
  let rest = message
  rest = rest.replace(PR_URL, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  rest = rest.replace(API_PR_URL, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  rest = rest.replace(QUALIFIED_REF, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  for (const match of rest.matchAll(BARE_REF)) add(repository, match[1]!)
  return found
}

/** The commit's committer date, else author date, in canonical ISO form; undefined when neither parses. */
export function commitTime(commit: GithubCommit): string | undefined {
  const raw = commit.commit.committer?.date ?? commit.commit.author?.date
  if (!raw) return undefined
  const normalized = isoTime(raw)
  return Number.isFinite(Date.parse(normalized)) ? normalized : undefined
}

/** Build the regret fact a revert commit records for one Ticket's pull request, or undefined when the commit has no usable time. */
export function regretFact(commit: GithubCommit, pull: { repository: string; number: number }, ticketId: string): Regret | undefined {
  const at = commitTime(commit)
  if (!at) return undefined
  return { at, ticketId, repository: pull.repository, pr: pull.number, sha: commit.sha,
    ...commit.html_url ? { url: commit.html_url } : {}, message: commit.commit.message }
}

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
const REVERTS_REFERENCE = /\breverts?\s+(?:#\d+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+|https?:\/\/\S+)/i
const QUOTED_TITLE = /^\s*reverts?\s+"((?:[^"\\]|\\.)*)"\s*(?:\(#(\d+)\)|#(\d+))?\s*$/i
const QUOTED_TRAILING_PR = /\(#(\d+)\)\s*$/
const EXPLICIT_REVERTS = /\breverts?\s+#(\d+)(?!\d)/gi
const PR_URL = /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?!\d)/gi
const API_PR_URL = /https?:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls\/(\d+)(?!\d)/gi
const QUALIFIED_REF = /(?<![A-Za-z0-9_.\/-])([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)(?!\d)/g

function addExplicit(text: string, repository: string, add: (repo: string, raw: string) => void): void {
  let rest = text
  rest = rest.replace(PR_URL, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  rest = rest.replace(API_PR_URL, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  rest = rest.replace(QUALIFIED_REF, (_match, owner: string, repo: string, number: string) => { add(`${owner}/${repo}`, number); return ' ' })
  for (const match of rest.matchAll(EXPLICIT_REVERTS)) add(repository, match[1]!)
}

/**
 * The pull requests a commit message reverts. A revert commit is one whose message starts with `Revert`/`Reverts`, or
 * uses an explicit `Reverts #N` (or qualified reference or pull request link) anywhere. A quoted revert title is parsed
 * structurally, so an issue number in the original title is not mistaken for a pull request: the trailing `(#N)` or
 * `#N` is taken as the reverted pull request, else a trailing `(#N)` inside the quotes (GitHub's squash form). Other
 * references are recognised only as links to pull request pages, qualified `owner/name#N`, or explicit `Reverts #N`.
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
  const lineEnd = message.search(/\r?\n/)
  const firstLine = lineEnd < 0 ? message : message.slice(0, lineEnd)
  const body = lineEnd < 0 ? '' : message.slice(lineEnd)
  const quoted = QUOTED_TITLE.exec(firstLine)
  if (quoted) {
    const trailing = quoted[2] ?? quoted[3]
    // An outer trailing reference names the reverted pull request; only the quoted title's own GitHub PR suffix is
    // considered when there is no outer reference, never arbitrary issue numbers inside the title.
    if (trailing) add(repository, trailing)
    else {
      const inside = QUOTED_TRAILING_PR.exec(quoted[1] ?? '')
      if (inside) add(repository, inside[1]!)
    }
    addExplicit(body, repository, add)
  } else addExplicit(message, repository, add)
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

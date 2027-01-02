/**
 * The operator credential the running instance holds (#387): what state it is in and, once it is past, the bounded attempt to
 * adopt the deployment's own bootstrap credential again.
 *
 * The runtime adopts a deployment-provisioned bootstrap credential at startup with `DEFAULT_OPERATOR_TTL_MS` — one hour — and
 * `accepted()` refuses a presented credential from its expiry instant. Nothing said so: an instance that ran longer than that
 * answered `Unauthorized` on every management route and closed its own door silently. This module is the two things that were
 * missing. `health()` names the state and the moment the credential stops being usable, in the shape `scratch` already uses, so
 * the overview and `/status` read it; `renew()` re-reads the deployment's file and adopts it again once the held credential is
 * past, writing the `credential.issue` record a startup writes.
 *
 * A re-adoption only helps the next request: a presented credential's expiry check stays where it is, and nothing here
 * resurrects one retroactively. The file is read under the same private-file discipline a start uses (`managedSecret`), so a
 * missing, malformed, symlinked or foreign-owned file is refused and the health entry says which.
 */
import type { Health } from '../sources/host.ts'
import { health } from '../sources/host.ts'
import type { ManagementAudit } from './audit.ts'
import type { ManagementPrincipals, ManagementScope } from './token.ts'

/** How often a running instance looks at its operator credential: once a minute is enough, and never while one is valid. */
export const OPERATOR_CREDENTIAL_CHECK_MS = 60 * 1000
/** The credential id a deployment's bootstrap credential is adopted under, as the startup adoption and its audit record name it. */
export const BOOTSTRAP_CREDENTIAL_ID = (operator: string): string => `bootstrap-${operator}`

/** The deployment's bootstrap setting, read when a re-adoption is needed so a changed file is what the next attempt reads. */
export interface OperatorCredentialSources {
  /** The bootstrap operator's name, or empty when the deployment provisions no bootstrap credential. */
  operator(): string
  /** The scopes the bootstrap credential holds, as the deployment setting lists them. */
  scopes(): readonly ManagementScope[]
  /** The deployment's file the secret is read from, or empty when it provisions none. */
  file(): string
  /** Read the deployment's file under the private-file discipline a start uses; throws naming the file, never its content. */
  read(path: string): string
}

/**
 * Adopt the deployment's bootstrap credential for `operator` and write the `credential.issue` record a startup writes: the actor
 * is the deployment, the target is the id the credential is held under, and the trail names it by its digest, never its secret.
 * A start and a re-adoption call this one function, so the two cannot drift in what they record or in what they adopt.
 * @throws whatever `adopt` throws for a grant it would not hold, and `UndurableAuditError` when the trail cannot be written.
 */
export function adoptBootstrap(host: OperatorCredentialHost, operator: string, scopes: readonly ManagementScope[], credential: string,
  now?: number): void {
  host.principals.adopt({ operatorId: operator, scopes, credential }, now)
  host.audit.durable({ operatorId: operator, credentialId: BOOTSTRAP_CREDENTIAL_ID(operator), scopes },
    { action: 'credential.issue', actor: 'deployment', scope: 'credentials:write',
      target: { kind: 'credential', id: BOOTSTRAP_CREDENTIAL_ID(operator) }, newDigest: host.principals.digests.digest(credential),
      result: 'applied', error: 'adopted the deployment-provisioned bootstrap credential' })
}

export interface OperatorCredentialHost {
  readonly principals: Pick<ManagementPrincipals, 'adopt' | 'status' | 'digests'>
  readonly audit: Pick<ManagementAudit, 'durable'>
}

/** Why the last re-adoption was refused, so the health entry says that reason until a re-adoption succeeds. */
type Renewal = { readonly at: number; readonly error: string }

/**
 * The operator credential's report and its recovery. `health()` is a read and never changes what is held; `renew()` is the one
 * write, and it acts only on a credential that has already expired, reading the deployment's setting at that moment so a
 * rewritten file is what the attempt reads. A refusal is kept (and reported) instead of being retried into the audit trail on
 * every tick, and is cleared by the adoption that succeeds.
 */
export class OperatorCredential {
  private renewal: Renewal | undefined
  /** Set while an attempt runs, so two ticks cannot both read and adopt: one adoption is enough. */
  private renewing = false
  constructor(private readonly sources: OperatorCredentialSources, private readonly host: OperatorCredentialHost,
    private readonly now: () => number = () => Date.now()) {}

  /** The credential this instance holds under the bootstrap id, whether it is still active or already past. */
  private held() {
    const operator = this.sources.operator()
    return operator === '' ? undefined : this.host.principals.status(BOOTSTRAP_CREDENTIAL_ID(operator))
  }

  /**
   * The operator credential's state, as `health` reports it: `ready` with the moment it stops being usable while it is valid,
   * and `error` with the moment it expired once it is past — naming the file a deployment provisions a new secret at, and the
   * reason it cannot be read when it cannot. A deployment that provisions none is `paused`: nothing is broken, and only the
   * instance token reads.
   */
  health(): Health {
    const operator = this.sources.operator(), held = this.held()
    // A deployment that provisions no bootstrap credential has no operator at all: nothing is broken, only the instance token reads.
    if (operator === '' || held === undefined) return { ...health('paused', 'operatorCredentialAbsent'), at: this.stamp() }
    const expiresAt = new Date(held.expiresAt).toISOString()
    // Rotated or revoked is an operator's own choice, not a door that closed: the next request is refused for the reason the
    // lifecycle recorded, and `operator/credentials` lists it. Only an expiry is the silent close this entry exists to end.
    if (held.state !== 'expired') return { ...health('ready', 'operatorCredentialActive', { operator, expiresAt }), at: this.stamp() }
    const file = this.sources.file()
    const renewal = this.renewal
    if (renewal === undefined) return { ...health('error', 'operatorCredentialExpired', { operator, expiresAt, file }), at: expiresAt }
    return { ...health('error', 'operatorCredentialMissing', { operator, expiresAt, file, error: renewal.error.replace(/\s+/g, ' ').trim() }),
      at: new Date(renewal.at).toISOString() }
  }

  /** The instant this state was read, as a health entry's `at`. */
  private stamp(): string { return new Date(this.now()).toISOString() }

  /**
   * Adopt the deployment's bootstrap credential again once the held one has expired, and do nothing at all while it is valid:
   * a valid credential is one an operator may have rotated deliberately, and a renewal would replace it for no reason.
   * @returns whether a credential was adopted by this call.
   */
  renew(): boolean {
    const held = this.held()
    // Never while the current credential is valid, and never for a credential an operator ended deliberately.
    if (held === undefined || held.state !== 'expired' || this.renewing) return false
    const operator = this.sources.operator(), file = this.sources.file()
    this.renewing = true
    try {
      // Fail closed: a file that is missing, symlinked, foreign-owned or malformed yields the refusal the start would raise,
      // and the health entry names it. Any scope the setting lists is checked by `adopt` itself, which throws otherwise.
      const credential = this.sources.read(file)
      const scopes = [...this.sources.scopes()]
      // The same adoption a startup records, written again, under this holder's clock: the re-adopted credential's lifetime
      // runs from the instant the instance saw the old one past, which is the instant `health()` reports it expired at.
      adoptBootstrap(this.host, operator, scopes, credential, this.now())
      this.renewal = undefined
      return true
    } catch (error) {
      this.renewal = { at: this.now(), error: error instanceof Error ? error.message : String(error) }
      return false
    } finally {
      this.renewing = false
    }
  }
}

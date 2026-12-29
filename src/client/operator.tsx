/**
 * The panel's operator side (docs/010-management-api.md, `docs/005-panel.md`): which credential this tab is and what it may
 * change, the field where an operator pastes one, and the reason a widening save needs.
 *
 * The credential is held in memory for the tab's lifetime: it is never written to storage, never shown again once the host
 * admits it, and presented only on mutations, with `x-orchestrator-principal: operator`.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Button, Modal, Tag } from './controls.tsx'
import { readOnlyOperator, usePanel } from './provider.tsx'
import { Section } from './widgets.tsx'

/** The issued form of an operator credential, which the host's classifier admits: a secret of 43 base64url characters. */
export const CREDENTIAL_FORM = /^management-(?:operator|bootstrap)-[A-Za-z0-9_-]{43}$/
/** The mutation scopes the panel's own controls need, in the order its pages present them. */
export const PANEL_SCOPES = ['settings:write', 'executor:write', 'prompts:write', 'sources:write', 'policy:write', 'tickets:write',
  'triggers:write', 'threads:write', 'decisions:write', 'setup:write', 'credentials:write'] as const

/**
 * The state line above every page: which principal this tab is using and what it can do. A read-only tab says so and offers the
 * field; a mutable one names the operator and the scopes the host admitted, and never the credential itself.
 */
export function OperatorPanel({ mutable: canMutate }: { mutable: boolean }) {
  const { t, operator } = usePanel()
  const [open, setOpen] = useState(false)
  const [pasted, setPasted] = useState('')
  const [invalid, setInvalid] = useState(false)
  const { session, refused } = operator
  // The panel's own gate decides what the line says, so a refusal or an unproven credential reads as read-only here too.
  const mutable = canMutate && session !== undefined && !readOnlyOperator(session)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = pasted.trim()
    // A credential without the issued form is never attempted: the field says so, and the panel stays read-only.
    if (!CREDENTIAL_FORM.test(text)) { setInvalid(true); return }
    setInvalid(false)
    setPasted('')
    operator.setSession(text)
  }
  const forget = () => { operator.setSession(undefined); setPasted(''); setInvalid(false) }
  const body = mutable
    ? t('operatorMutableBody', { name: session.operatorId ?? '', scopes: (session.scopes ?? []).filter(scope => scope.endsWith(':write'))
      .join(t('listSeparator')) })
    : session === undefined ? t('operatorReadOnlyBody') : t('operatorProving')
  return <section className="dt-operator" data-state={mutable ? 'mutable' : 'readonly'} data-testid="operator-panel">
    <div className="dt-operator-head">
      <span className="dt-operator-title">{t('operatorTitle')}</span>
      <Tag tone={mutable ? 'success' : 'quiet'} data-state={mutable ? 'mutable' : 'readonly'}>{t(mutable ? 'operatorMutable'
        : 'operatorReadOnly')}</Tag>
    </div>
    <p className="dt-operator-body" data-testid="operator-state">{body}</p>
    {session === undefined && refused !== undefined && <p className="dt-operator-problem" role="alert" data-testid="operator-refused">
      {t('operatorRefused')}
    </p>}
    {session !== undefined ? <div className="dt-operator-actions">
      <Button variant={mutable ? 'ghost' : 'outline'} size="sm" onClick={forget}>{t(mutable ? 'operatorForget' : 'operatorReplace')}</Button>
      {/* A tab holds a credential only until the next reload: the field is offered beside it to present another at once. */}
      <form className="dt-operator-row" onSubmit={submit} noValidate>
        <span className={`dt-input dt-mono${invalid || refused !== undefined ? ' dt-operator-invalid' : ''}`}>
          <input id="dt-operator-credential" type="password" autoComplete="off" spellCheck={false} value={pasted}
            aria-label={t('operatorReplace')} aria-invalid={invalid || undefined}
            onChange={event => { setPasted(event.target.value); setInvalid(false) }} />
        </span>
        <Button type="submit" variant="outline" size="sm" disabled={!pasted.trim()}>{t('operatorUse')}</Button>
      </form>
    </div> : <form className="dt-operator-form" onSubmit={submit} noValidate>
      <label className="dt-operator-label" htmlFor="dt-operator-credential">{t('operatorField')}</label>
      <div className="dt-operator-row">
        <span className={`dt-input dt-mono${invalid || refused !== undefined ? ' dt-operator-invalid' : ''}`}>
          <input id="dt-operator-credential" type="password" autoComplete="off" spellCheck={false} value={pasted}
            aria-invalid={invalid || refused !== undefined || undefined} aria-describedby={invalid || refused !== undefined
              ? 'dt-operator-problem' : 'dt-operator-help'} placeholder="management-bootstrap-…"
            onChange={event => { setPasted(event.target.value); setInvalid(false) }} />
        </span>
        <Button type="submit" variant="primary" size="sm" disabled={!pasted.trim()}>{t('operatorUse')}</Button>
      </div>
      {invalid || refused !== undefined
        ? <p id="dt-operator-problem" className="dt-operator-problem" role="alert" data-testid="operator-problem">
          {t(invalid ? 'operatorInvalid' : 'operatorRefused')}
        </p>
        : <p id="dt-operator-help" className="dt-operator-help">{t('operatorFieldHint')}</p>}
    </form>}
    <div className="dt-operator-more">
      <button type="button" className="dt-textlink" aria-expanded={open} onClick={() => setOpen(!open)}>{t('operatorWhatCanIChange')}</button>
      {open && <div className="dt-operator-scopes">
        <p className="dt-hint">{t('operatorScopesIntro')}</p>
        <ul className="dt-operator-scope-list">{PANEL_SCOPES.map(scope => <li key={scope} data-granted={
          (session?.scopes ?? []).includes(scope) || undefined}>
          <code>{scope}</code> <span>{t(`scope.${scope}`)}</span></li>)}</ul>
      </div>}
    </div>
  </section>
}

/**
 * The reason a widening save cites. The host admits such a save and refuses it with `approvalRequired` until its operator
 * records why they widen it (#342); the panel asks here and resends the very save, so the reason the block's history shows
 * and the audit digests is the operator's own word.
 */
export function ApprovalDialog() {
  const { t, operator } = usePanel()
  const [reason, setReason] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const ask = operator.asking
  // The dialog takes the focus when it opens, on the field the operator came to fill, and restores it when it closes.
  useEffect(() => {
    if (ask !== undefined) { field.current?.focus(); return }
    setReason('')
  }, [ask])
  if (ask === undefined) return null
  const close = () => { setReason(''); ask.answer(undefined) }
  const confirm = () => { const text = reason.trim(); if (!text) return; setReason(''); ask.answer(text) }
  return <Modal open onClose={close} title={t('approvalTitle')} closeLabel={t('cancel')} description={t('approvalIntro')}
    footer={<>
      <Button variant="ghost" onClick={close}>{t('cancel')}</Button>
      <Button variant="primary" disabled={!reason.trim()} onClick={confirm}>{t('approvalSend')}</Button>
    </>}>
    <Section title={t('approvalReason')}>
      <textarea ref={field} className="dt-textarea" rows={3} maxLength={500} value={reason}
        placeholder={t('approvalReasonPlaceholder')} aria-label={t('approvalReason')}
        onChange={event => setReason(event.target.value)} />
      <p className="dt-hint">{t('approvalReasonHint')}</p>
    </Section>
  </Modal>
}

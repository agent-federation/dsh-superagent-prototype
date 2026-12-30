/**
 * A Telegram chat suite's start: the Bot API stubbed onto a `sent` list, a runtime whose Telegram Source takes direct messages
 * from `OWNER`, `STRANGER` and a listed bot, in `observe` mode, and a clock each message advances past the answers before it.
 */
import { vi } from 'vitest'
import { Engine } from '../../src/core/index.ts'
import { Commands } from '../../src/infra/commands.ts'
import { telegramKind } from '../../src/sources/telegram.ts'
import { ANSWER_WINDOW_MS } from '../../src/app/answer.ts'
import { MUTATION_SCOPES } from '../../src/app/token.ts'
import { startRuntime } from './host.ts'
import { stubTelegram } from './telegram.ts'

export const BOT = { id: '999', username: 'dsh_bot' }
export const TOKEN = '123456:TEST-TOKEN'
/** The owner's direct chat with the bot, and the senders a test writes as. */
export const CHAT = 7018897067, OWNER = '7018897067', STRANGER = '555444', LISTED_BOT = '424242'
/** The operator credential the deployment holds: without one an operator command would be refused instead of acted on. */
const BOOTSTRAP_SECRET = Buffer.from('d'.repeat(32)).toString('base64url'), BOOTSTRAP = { operator: 'zaebee', scopes: [...MUTATION_SCOPES],
  credential: `management-bootstrap-${BOOTSTRAP_SECRET}`, credentialFile: '' }

/** One chat suite: its runtime, what it sent, and the clock its messages are dated by. */
export interface TelegramChat {
  readonly host: Awaited<ReturnType<typeof startRuntime>>
  readonly runtime: Awaited<ReturnType<typeof startRuntime>>['runtime']
  /** Every message the runtime sent, as the Bot API recorded it. */
  readonly sent: { chat_id: string; text: string }[]
  /** The next date a message is given, already past every answer the chat got before it. */
  next(): number
  /** Move the clock past the chats' windows, so the next test asks after the last answer rather than inside it. */
  later(): void
  /** Stop the runtime and restore what the suite stubbed. */
  stop(): Promise<void>
}

/** Start one chat suite's runtime, with the Bot API stubbed onto `sent`. */
export async function telegramChat(sent: { chat_id: string; text: string }[]): Promise<TelegramChat> {
  stubTelegram(sent)
  // A working spy on the Engine, so the runtime's own passes still decide everything (vitest 4 refuses a suite replacing one).
  const decide = Engine.prototype.decide
  if (!(decide as unknown as { mock?: unknown }).mock) {
    vi.spyOn(Engine.prototype, 'decide').mockImplementation(function (this: Engine, ...args: Parameters<Engine['decide']>) {
      return decide.apply(this, args)
    })
  }
  const h = await startRuntime(undefined, undefined, { bootstrap: BOOTSTRAP })
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'credential').mockImplementation(async (name: string) => name === 'TELEGRAM_BOT_TOKEN' ? TOKEN : undefined)
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : {
    default_branch: 'master', permissions: { push: true } })
  h.runtime.sources.register(telegramKind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    telegram: { enabled: true, config: { chats: [], directMessages: true } } },
  policy: { ...settings.policy, sources: { ...settings.policy.sources,
    telegram: { allowed: [{ id: OWNER, name: 'Owner' }], bots: [{ id: LISTED_BOT, name: 'Helper bot' }] } } } })
  let dates = Math.floor(Date.now() / 1000) + 3600
  return { host: h, runtime: h.runtime, sent, next: () => dates++, later: () => {
    dates = Math.max(dates, Math.floor(Date.now() / 1000) + ANSWER_WINDOW_MS / 1000 + 1) },
  stop: async () => { vi.unstubAllGlobals(); vi.useRealTimers(); await h.stop() } }
}

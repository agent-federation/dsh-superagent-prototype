/** The Telegram senders a chat test stubs: the Bot API's `sendMessage` records what the runtime sends, and every other call succeeds. */
import { vi } from 'vitest'

/** One line the runtime sent, and the chat it sent it to. */
export interface SentMessage { chat_id: string; text: string }

/** Stub `fetch` as the Telegram Bot API answers: each `sendMessage` is pushed onto `sent` with the id of the message it would create. */
export function stubTelegram(sent: SentMessage[]): void {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/sendMessage')) {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { chat_id?: string; text?: string }
      sent.push({ chat_id: String(payload.chat_id ?? ''), text: payload.text ?? '' })
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9000 + sent.length } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 })
  }))
}

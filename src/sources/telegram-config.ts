/** Telegram Source configuration schema and shared identity types. */
import { z } from 'zod'

export const SOURCE = 'telegram'

/** Bot identity resolved by getMe; ids are decimal strings like every Telegram id in the domain. */
export interface TelegramBot { id: string; username: string }

/** A chat the Source may receive from; chat ids are numeric strings (groups are negative). */
export const TelegramChatSchema = z.object({
  chatId: z.string().regex(/^-?\d+$/, 'A Telegram chat id'),
  name: z.string().trim().max(60).optional(),
  listen: z.enum(['mentions', 'all']),
}).strict()

export const TelegramConfigSchema = z.object({
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'A credential reference name').default('TELEGRAM_BOT_TOKEN'),
  chats: z.array(TelegramChatSchema)
    .refine(chats => new Set(chats.map(chat => chat.chatId)).size === chats.length, 'Duplicate chat IDs')
    .default([]),
  otherChats: z.enum(['none', 'mentions']).default('none'),
  directMessages: z.boolean().default(true),
  pollTimeoutSeconds: z.number().int().min(0).max(50).default(25),
}).strict()
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>

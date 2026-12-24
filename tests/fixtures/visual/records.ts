/** Panel data the visual fixture answers besides the Source settings page: empty where the capture never shows it. */
export const TICKETS = { open: [], ended: [], items: [], total: 0, next_offset: null }
export const THREADS = { items: [], total: 0, next_offset: null }
export const TRIGGERS = { items: [], total: 0, next_offset: null }
export const ticketPage = (id: string) => ({ error: 'not found', id })
export const threadPage = (key: string) => ({ error: 'not found', key })

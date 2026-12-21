/** Shared logical row/byte accounting and wall-clock helpers for the diagnostics read budget. */

/** UTF-8 bytes of one source value admitted to query processing (not physical disk/page-cache I/O). */
export function valueByteLength(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (typeof value === 'number' || typeof value === 'boolean') return Buffer.byteLength(String(value), 'utf8')
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') } catch { return 0 }
}

/** Sum of source-value bytes for one returned SQL row. */
export function rowByteLength(row: readonly unknown[]): number {
  let total = 0
  for (const value of row) total += valueByteLength(value)
  return total
}

/** Mutable row/byte budget shared by all SQL reads of one diagnostics request; a non-admitted row sets the matching cap. */
export class RowBudget {
  rows = 0
  bytes = 0
  rowCapHit = false
  readCapHit = false
  readonly maxRows: number
  readonly maxBytes: number

  constructor(maxRows: number, maxBytes: number) {
    this.maxRows = maxRows
    this.maxBytes = maxBytes
  }

  /** Whether all rows of a step may still be attempted without exceeding a cap. */
  get exhausted(): boolean { return this.rowCapHit || this.readCapHit }

  /** Remaining rows that can still be admitted; `LIMIT` queries ask for one extra row to detect the cap. */
  get remainingRows(): number { return Math.max(0, this.maxRows - this.rows) }

  /** Admits one row if it fits both budgets; otherwise leaves it out and records which cap was reached. */
  admit(row: readonly unknown[]): boolean {
    if (this.exhausted) return false
    if (this.rows >= this.maxRows) { this.rowCapHit = true; return false }
    const bytes = rowByteLength(row)
    if (this.bytes + bytes > this.maxBytes) { this.readCapHit = true; return false }
    this.rows += 1
    this.bytes += bytes
    return true
  }

  /** Admits a non-SQL in-memory payload (health snapshot entry or host probe) against the same budget. */
  admitValue(value: unknown): boolean {
    if (this.exhausted) return false
    if (this.rows >= this.maxRows) { this.rowCapHit = true; return false }
    const bytes = valueByteLength(value)
    if (this.bytes + bytes > this.maxBytes) { this.readCapHit = true; return false }
    this.rows += 1
    this.bytes += bytes
    return true
  }
}

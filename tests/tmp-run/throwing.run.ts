/** A spec that leaves a store behind and then throws, run on its own: its run must still remove what it created (#378). */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { it } from 'vitest'

import { tempDir } from '../fixtures/tmp.ts'

it('creates a store and fails', () => {
  const directory = tempDir('throwing')
  writeFileSync(join(directory, 'db.sqlite'), 'store')
  throw new Error('this spec throws after creating its store')
})

/**
 * A spec that passes, writing into the suite's root: the acceptance spec starts it as a run of its own, and that run must remove
 * what it created (#378). It lives outside `tests/**\/*.spec.ts` so the suite does not collect it.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { tempDir } from '../fixtures/tmp.ts'

it('creates a store in the suite\'s root', () => {
  const directory = tempDir('passing')
  writeFileSync(join(directory, 'db.sqlite'), 'store')
  expect(directory.startsWith(process.env.TMPDIR ?? '')).toBe(true)
})

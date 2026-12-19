import { expect, it } from 'vitest'
import { assertNodeVersion, nodeSupported } from '../src/node-version.ts'

it.each([
  ['22.22.3', false], ['24.22.2', false], ['24.22.3', true], ['24.24.0', true],
  ['25.1.0', false], ['26.13.0', false], ['26.13.1', true], ['26.15.1', true], ['27.0.0', true], ['garbage', false],
])('reads Node %s as supported: %s', (version, expected) => { expect(nodeSupported(version)).toBe(expected) })

it('rejects an unsupported process version with the required range instead of starting', () => {
  expect(() => assertNodeVersion('22.22.3'))
    .toThrow('dsh-superagent requires Node ^24.22.3 || >=26.13.1; this process runs Node 22.22.3')
  expect(() => assertNodeVersion('26.15.1')).not.toThrow()
})

import { tmpdir } from 'node:os'
import { defineConfig, type Plugin } from 'vitest/config'
import { makeRoot, SOCKET_ROOTS_DIRECTORY, sweepRoots } from './tests/fixtures/tmp.ts'

/**
 * The suite's temporary root (#378), owned by the process that runs the tests: it removes the roots that runs ended without
 * removing left behind — older than the age bound, which a signal or `SIGKILL` ends a run without giving it a chance to — makes its
 * own, and removes it again when it ends, a failing suite included.
 */
function suiteRoot(): Plugin {
  let root: { remove: () => void } | undefined
  return {
    name: 'dsh-suite-root',
    configResolved() {
      // The host's temporary directory, before any root of ours is exported as TMPDIR: the socket directories need it.
      process.env.DSH_SUITE_HOST_TMPDIR ??= tmpdir()
      // Both places a run leaves a root: the checkout's, and the short one the socket directories live under.
      sweepRoots()
      sweepRoots(SOCKET_ROOTS_DIRECTORY)
      root = makeRoot()
      // A run that ends without closing its Vite servers — vitest ends one with a signal without running its hooks — still ends
      // with the code a completed or failed run ends with, and that code is what removes the root.
      process.once('exit', code => { if (code === 0 || code === 1) root?.remove() })
    },
    closeBundle() { root?.remove(); root = undefined },
  }
}

export default defineConfig({
  plugins: [suiteRoot()],
  // Share one React instance across DSH client packages and tests.
  resolve: { dedupe: ['react', 'react-dom'] },
  test: { include: ['tests/**/*.spec.{ts,tsx}'] },
})

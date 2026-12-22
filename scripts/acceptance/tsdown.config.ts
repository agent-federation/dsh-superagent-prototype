import { defineConfig } from 'tsdown'

/** Builds scripts/acceptance/c2-cli.ts into a standalone Node CLI for the C-2 acceptance runner. */
export default defineConfig([
  {
    entry: { 'c2-cli': './c2-cli.ts' },
    outDir: process.env.DSH_ACCEPTANCE_OUTPUT ?? 'lib/acceptance',
    format: 'esm',
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: false,
    clean: false,
    deps: { alwaysBundle: ['zod'], neverBundle: [/^@deepseek-ai\//] },
  },
])

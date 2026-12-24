/**
 * The workflow fixtures of issue #199. The guard is proved twice over: against the repository's own workflows (which must be
 * green), and against these fixtures, where one valid workflow and one invalid workflow carry the same pins and differ only
 * in the one pin that must be refused. Nothing here is executed by GitHub; the fixtures are text the guard reads.
 */

/** The workflow a correct pin policy leaves green: every pin is a full commit SHA its repository holds. */
export const VALID_WORKFLOW = `# A workflow whose pins the guard accepts.
name: Fixture valid
on: workflow_dispatch
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - name: Set up Node
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          cache: pnpm
      - name: Run the build
        id: build
        uses: pnpm/action-setup@9bbca1e9dc2902adb87e8780fe5c98796985a62d # v6.1.1
      # A commented pin is still read: the guard does not depend on GitHub's YAML parser to decide what a step is.
      # - uses: actions/checkout@main
      - run: echo built
`

/**
 * The same workflow with exactly one defect: a step written `@main`. The branch moves under the pin, so the workflow is
 * unpinned; the failure must name the workflow, the job, the step and the ref.
 */
export const INVALID_WORKFLOW = VALID_WORKFLOW
  .replace('  build:\n', '  build:\n')
  .replace(
    '      - name: Run the build\n        id: build\n        uses: pnpm/action-setup@9bbca1e9dc2902adb87e8780fe5c98796985a62d # v6.1.1\n',
    '      - name: Run the build\n        id: build\n        uses: pnpm/action-setup@main\n',
  )

/** A pin that is a SHA from another repository: it has 40 hexadecimal characters and belongs to no commit of this action. */
export const FOREIGN_SHA = '5e57cd118135c172c67f5ea0e0c5ac3c6a9b8f9c'

/** The workflow that failed the first owner-approved release run (#192/#193): a `docker/login-action` pin that resolves nowhere. */
export const UNRESOLVABLE_WORKFLOW = `name: Fixture unresolvable
on: workflow_dispatch
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - name: Log in to GHCR
        uses: docker/login-action@${FOREIGN_SHA} # v3.5.0
`

/** A typo: a short SHA, which is not a pin at all. */
export const SHORT_SHA_WORKFLOW = `name: Fixture short
on: workflow_dispatch
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@3d3c42e
`

/** The pin file a fixture test writes, recording the two actions a valid fixture pins. */
export const POLICIES: Record<string, unknown> = {
  valid: {
    verify: ['commits'],
    runs: 'unresolvable',
    pins: {
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1': { tag: 'v7.0.1', sha: '3d3c42e5aac5ba805825da76410c181273ba90b1' },
      'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce': { tag: 'v7.2.0', sha: '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce' },
      'pnpm/action-setup@9bbca1e9dc2902adb87e8780fe5c98796985a62d': { tag: 'v6.1.1', sha: '9bbca1e9dc2902adb87e8780fe5c98796985a62d' },
    },
  },
}

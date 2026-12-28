/**
 * The deployment's host-side workspace refusal check (`verifySandboxWorkspace`), as the integration fixture runs it
 * inside the Worker image: bundled to a single file by the fixture, so it needs no package from the image.
 */
import { verifySandboxWorkspace } from '../../src/sandbox/workspace.ts'

verifySandboxWorkspace(process.argv[2] ?? '')

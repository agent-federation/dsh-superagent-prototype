// Re-verifies a review.run/1 with the provider value as a supplied secret: the receipt's bundle/no-secrets check is the
// one that has to fail, and the value must not appear in the receipt's own text.
import { readFileSync } from 'node:fs'
import { artifactText, verifyArtifact } from '../../../../src/review/invocation.ts'

const [artifactPath, secret] = process.argv.slice(2)
const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'))
const receipt = verifyArtifact(artifact, { suppliedSecrets: [secret] })
process.stdout.write(JSON.stringify({ verdict: receipt.verdict, checks: receipt.checks.filter(check => check.id === 'bundle/no-secrets'),
  secretInArtifact: artifactText(artifact).includes(secret), secretInReceipt: JSON.stringify(receipt).includes(secret) }, null, 2) + '\n')

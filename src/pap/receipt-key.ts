/**
 * Receipt signing: a written receipt is signed with a host-local Ed25519 key so a receipt file can be
 * distinguished from a hand-written JSON document. The key is created beside the receipts with mode 0600;
 * the receipt carries the public key and key id, and a consumer that pins the key can verify it.
 *
 * This is tamper evidence, not remote attestation: a host compromise can replace both the key and the
 * receipt. A consumer that needs an external trust anchor still has to pin the public key out of band.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalBytes } from './format.ts'
import type { Receipt } from './types.ts'

const KEY_FILE = '.pap-receipt-key.json'

interface StoredKey {
  readonly version: 1
  readonly keyId: string
  readonly privateKey: string
  readonly publicKey: string
}

interface SigningKey {
  readonly keyId: string
  readonly privateKey: ReturnType<typeof createPrivateKey>
  readonly publicKey: string
}

const keyIdOf = (publicKeyDer: Buffer): string => `sha256:${createHash('sha256').update(publicKeyDer).digest('hex')}`

function loadOrCreateKey(directory: string): SigningKey {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, KEY_FILE)
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, 'utf8')) as StoredKey
    if (stored.version !== 1 || typeof stored.privateKey !== 'string' || typeof stored.publicKey !== 'string' || stored.keyId !== keyIdOf(Buffer.from(stored.publicKey, 'base64url')))
      throw new Error(`the receipt signing key ${path} is malformed`)
    return { keyId: stored.keyId, privateKey: createPrivateKey({ key: Buffer.from(stored.privateKey, 'base64url'), format: 'der', type: 'pkcs8' }), publicKey: stored.publicKey }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' })
  const publicDer = publicKey.export({ format: 'der', type: 'spki' })
  const stored: StoredKey = { version: 1, keyId: keyIdOf(publicDer), privateKey: privateDer.toString('base64url'), publicKey: publicDer.toString('base64url') }
  writeFileSync(path, `${JSON.stringify(stored)}\n`, { mode: 0o600 })
  return { keyId: stored.keyId, privateKey: createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' }), publicKey: stored.publicKey }
}

/** The canonical bytes a signature covers: the receipt without its own signature member. */
const signedBytes = (receipt: Receipt): Buffer => {
  const { receiptSignature: _ignored, ...body } = receipt
  return canonicalBytes(body)
}

/** Sign one receipt with the receipt directory's key, returning the signed value to write. */
export function signReceipt(directory: string, receipt: Receipt): Receipt {
  const key = loadOrCreateKey(directory)
  const signature = sign(null, signedBytes(receipt), key.privateKey).toString('base64url')
  return { ...receipt, receiptSignature: { algorithm: 'ed25519', keyId: key.keyId, publicKey: key.publicKey, signature } }
}

/** Verify a receipt's signature against the public key it carries; a missing or malformed signature is false. */
export function verifyReceiptSignature(receipt: Receipt): boolean {
  const signature = receipt.receiptSignature
  if (signature === undefined || signature.algorithm !== 'ed25519') return false
  try {
    const publicKey = createPublicKey({ key: Buffer.from(signature.publicKey, 'base64url'), format: 'der', type: 'spki' })
    if (keyIdOf(Buffer.from(signature.publicKey, 'base64url')) !== signature.keyId) return false
    return verify(null, signedBytes(receipt), publicKey, Buffer.from(signature.signature, 'base64url'))
  } catch { return false }
}

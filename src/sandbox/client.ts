/**
 * Worker-side broker client: sends one framed request over the Assignment's broker
 * Unix socket and reads one framed response. Used by the in-container `git`/`gh`/
 * `lark-cli` clients and by tests.
 */
import net from 'node:net'
import { encodeBrokerRequest, readBrokerResponse, type BrokerRequestHeader, type BrokerResponse } from './protocol.ts'

export interface BrokerClientOptions {
  /** Container-side socket path, e.g. `/run/dsh-broker/broker.sock`. */
  socketPath: string
  timeoutMs?: number
}

/** Sends one request (one connection) and resolves with the broker's response. */
export function brokerRequest(options: BrokerClientOptions, header: BrokerRequestHeader, payload?: Uint8Array): Promise<BrokerResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(options.socketPath)
    let settled = false
    const finish = (error: unknown, value?: BrokerResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error instanceof Error ? error : new Error(String(error)))
      else resolve(value!)
    }
    const timer = setTimeout(() => finish(new Error(`broker request timed out after ${options.timeoutMs ?? 180_000} ms`)), options.timeoutMs ?? 180_000)
    timer.unref?.()
    socket.once('connect', () => {
      try {
        socket.write(encodeBrokerRequest(header, payload))
      } catch (error) {
        finish(error)
      }
    })
    socket.once('error', error => finish(error))
    socket.once('close', () => { if (!settled) finish(new Error('the broker closed the connection without a response')) })
    readBrokerResponse(socket).then(response => finish(undefined, response), error => finish(error))
  })
}

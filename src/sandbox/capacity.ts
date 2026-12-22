/**
 * Host capacity reservation for U16-C gated Git operations.
 *
 * Admission is a point-in-time check against live host facts (`/proc/meminfo` and
 * `statfs` of BROKER_FS) plus the reservations already granted. Disk reservations
 * are held for the whole Git operation (the temp repository and incoming bundle live
 * between gated Git children); memory reservations are held per active gated child.
 * Anything that cannot be measured or does not fit is refused before a Git process
 * starts.
 */
import { readFileSync, statfsSync } from 'node:fs'

/** Fixed/default capacity constants from the U16-C specification. */
export const CAPACITY = {
  /** Disk reservation per active Git operation: covers the conservative 354 MiB peak (64 MiB bundle + 256 MiB pack + two 16 MiB index slots + 2 MiB metadata); the measured peak is <=338 MiB because Git writes one index at a time (as in docs/acceptance AC-46). */
  operationDiskReserveBytes: 384 * 1024 * 1024,
  /** Memory limit / reservation per active gated Git child. */
  memoryReserveBytes: 1024 * 1024 * 1024,
  /** Memory headroom: max(512 MiB, 10% of MemTotal). */
  memoryHeadroomMinBytes: 512 * 1024 * 1024,
  memoryHeadroomRatio: 0.1,
  /** Disk headroom kept free on BROKER_FS. */
  diskHeadroomBytes: 256 * 1024 * 1024,
  /** Reserve for operation records, audit metadata, partial writes and quarantine. */
  bookkeepingReserveBytes: 64 * 1024 * 1024,
  /** Future-growth reservation per live Assignment mirror. */
  mirrorReserveBytes: 256 * 1024 * 1024,
  /** Hard cap on concurrent gated Git operations. */
  maxConcurrentOperations: 4,
  /** Hard cap on one Assignment mirror's size. */
  mirrorCapBytes: 256 * 1024 * 1024,
} as const

/** Refused by the host capacity budget; the operation must not start. */
export class ResourceBudgetError extends Error {
  readonly code = 'resource_budget_exhausted'
  constructor(message: string) {
    super(message)
    this.name = 'ResourceBudgetError'
  }
}

export interface CapacityProbes {
  memTotal(): number
  memAvailable(): number
  /** Space available to the service user on BROKER_FS (`statfs.bavail * bsize`). */
  freeBytes(): number
  /** Bytes reserved for future growth of live Assignment mirrors. */
  mirrorFuture(): number
}

export interface AdmissionFacts {
  activeOperations: number
  activeMemoryBytes: number
  activeDiskBytes: number
  mirrorFuture: number
  memTotal: number
  memAvailable: number
  freeBytes: number
  operationDiskReserveBytes?: number
  operationMemoryReserveBytes?: number
}

export type AdmissionDecision = { admitted: true } | { admitted: false; reason: string }

/** headroom = max(512 MiB, 10% of MemTotal). */
export function memoryHeadroom(memTotal: number): number {
  return Math.max(CAPACITY.memoryHeadroomMinBytes, Math.floor(memTotal * CAPACITY.memoryHeadroomRatio))
}

/**
 * The strict admission rule:
 * - disk:  mirrorFuture + activeDisk + newDisk + DISK_HEADROOM + BOOKKEEPING < freeBytes
 * - memory: activeMemory + newMemory + memoryHeadroom <= memAvailable
 * - count:  activeOperations < maxConcurrentOperations
 */
export function decideAdmission(facts: AdmissionFacts): AdmissionDecision {
  const diskReserve = facts.operationDiskReserveBytes ?? CAPACITY.operationDiskReserveBytes
  const memoryReserve = facts.operationMemoryReserveBytes ?? CAPACITY.memoryReserveBytes
  if (facts.activeOperations >= CAPACITY.maxConcurrentOperations)
    return { admitted: false, reason: `concurrency limit of ${CAPACITY.maxConcurrentOperations} Git operations reached` }
  const headroom = memoryHeadroom(facts.memTotal)
  const memoryRequired = facts.activeMemoryBytes + memoryReserve + headroom
  if (memoryRequired > facts.memAvailable)
    return { admitted: false, reason: `memory not available: need ${memoryRequired} bytes (reserve + headroom), ${facts.memAvailable} available` }
  const diskRequired = facts.mirrorFuture + facts.activeDiskBytes + diskReserve + CAPACITY.diskHeadroomBytes + CAPACITY.bookkeepingReserveBytes
  if (diskRequired >= facts.freeBytes)
    return { admitted: false, reason: `disk not available: need strictly more than ${diskRequired} bytes (reserve + headroom + bookkeeping), ${facts.freeBytes} free` }
  return { admitted: true }
}

interface ActiveOperation { diskBytes: number; assignmentId?: string }

/** Tracks admitted operations and active gated children against a live probe set. */
export class SandboxCapacity {
  private readonly operations = new Map<string, ActiveOperation>()
  private readonly children = new Map<string, number>()
  private blocked: string | undefined

  constructor(private readonly probes: CapacityProbes) {}

  /** Why the broker is in degraded mode (section of the specification's fail-closed rules), if it is. */
  get blockedReason(): string | undefined { return this.blocked }

  /** Enters degraded mode: no new operation, child or sandbox may be admitted until an operator resolves it. */
  block(reason: string): void { this.blocked ??= reason }

  /** Leaves degraded mode (operator resolution or a confirmed clean startup sweep). */
  unblock(): void { this.blocked = undefined }

  get activeOperations(): number { return this.operations.size }
  get activeDiskBytes(): number { let sum = 0; for (const operation of this.operations.values()) sum += operation.diskBytes; return sum }
  get activeChildren(): number { let sum = 0; for (const value of this.children.values()) sum += value; return sum }
  get activeMemoryBytes(): number { return this.activeChildren * CAPACITY.memoryReserveBytes }

  /** Current live facts and admission decision without changing anything. */
  admission(): AdmissionDecision {
    if (this.blocked) return { admitted: false, reason: `broker is degraded: ${this.blocked}` }
    return decideAdmission({ activeOperations: this.activeOperations, activeMemoryBytes: this.activeMemoryBytes,
      activeDiskBytes: this.activeDiskBytes, mirrorFuture: this.probes.mirrorFuture(), memTotal: this.probes.memTotal(),
      memAvailable: this.probes.memAvailable(), freeBytes: this.probes.freeBytes() })
  }

  /** Checks that live memory/disk still leave the fixed headroom; used just before unlocking a Git scope. */
  pressureOk(): string | undefined {
    if (this.blocked) return `broker is degraded: ${this.blocked}`
    const memTotal = this.probes.memTotal(), memAvailable = this.probes.memAvailable()
    const requiredMemory = memoryHeadroom(memTotal) + CAPACITY.memoryReserveBytes
    if (memAvailable < requiredMemory) return `memory pressure: ${memAvailable} bytes available, need ${requiredMemory}`
    const free = this.probes.freeBytes()
    const requiredDisk = CAPACITY.diskHeadroomBytes + CAPACITY.bookkeepingReserveBytes
    if (free < requiredDisk) return `disk pressure: ${free} bytes free, need ${requiredDisk}`
    return undefined
  }

  /**
   * Reserves disk for one whole Git operation and checks that one child's memory would fit.
   * When `assignmentId` is given, at most one operation per Assignment may be active at a time.
   */
  reserveOperation(operationId: string, assignmentId?: string): void {
    if (this.operations.has(operationId)) throw new Error(`Operation ${operationId} already holds a reservation`)
    if (assignmentId !== undefined) {
      for (const operation of this.operations.values()) {
        if (operation.assignmentId === assignmentId)
          throw new ResourceBudgetError(`an operation is already active for Assignment ${assignmentId}`)
      }
    }
    const decision = this.admission()
    if (!decision.admitted) throw new ResourceBudgetError(decision.reason)
    this.operations.set(operationId, { diskBytes: CAPACITY.operationDiskReserveBytes,
      ...assignmentId !== undefined ? { assignmentId } : {} })
  }

  /** Reserves memory for one active gated child; call before creating its systemd scope. */
  reserveChild(operationId: string): void {
    if (this.blocked) throw new ResourceBudgetError(`broker is degraded: ${this.blocked}`)
    if (!this.operations.has(operationId)) throw new Error(`Operation ${operationId} has no disk reservation`)
    const memTotal = this.probes.memTotal(), memAvailable = this.probes.memAvailable()
    const required = this.activeMemoryBytes + CAPACITY.memoryReserveBytes + memoryHeadroom(memTotal)
    if (required > memAvailable) throw new ResourceBudgetError(`memory not available for a Git child: need ${required} bytes, ${memAvailable} available`)
    this.children.set(operationId, (this.children.get(operationId) ?? 0) + 1)
  }

  /** Releases one child's memory reservation after its scope is confirmed terminated. */
  releaseChild(operationId: string): void {
    const count = this.children.get(operationId) ?? 0
    if (count <= 1) this.children.delete(operationId)
    else this.children.set(operationId, count - 1)
  }

  /** Releases an operation's disk reservation after its temp files are removed. */
  releaseOperation(operationId: string): void {
    this.operations.delete(operationId)
    if ((this.children.get(operationId) ?? 0) === 0) this.children.delete(operationId)
  }

  /** Live probes from the host: /proc/meminfo and statfs(BROKER_FS). */
  static hostProbes(brokerFs: string, mirrorFuture: () => number): CapacityProbes {
    return {
      memTotal: () => readMemInfo().total,
      memAvailable: () => readMemInfo().available,
      freeBytes: () => {
        const stats = statfsSync(brokerFs)
        return stats.bavail * stats.bsize
      },
      mirrorFuture,
    }
  }
}

/** Reads MemTotal and MemAvailable (bytes) from `/proc/meminfo`. */
export function readMemInfo(path = '/proc/meminfo'): { total: number; available: number } {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { total: 0, available: 0 }
  }
  const value = (name: string): number => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(text)
    return match ? Number(match[1]) * 1024 : 0
  }
  return { total: value('MemTotal'), available: value('MemAvailable') }
}

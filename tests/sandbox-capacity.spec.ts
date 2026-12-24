import { describe, expect, it } from 'vitest'
import { CAPACITY, decideAdmission, memoryHeadroom, readMemInfo, ResourceBudgetError, SandboxCapacity, type CapacityProbes } from '../src/sandbox/capacity.ts'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
// Measured on the fleet host on 2026-12-22.
const HOST = { memTotal: 7_944_080 * 1024, memAvailable: 3_719_744 * 1024, freeBytes: 3_318_116_352 }

const probes = (over: Partial<CapacityProbes> = {}): CapacityProbes => ({
  memTotal: () => HOST.memTotal, memAvailable: () => HOST.memAvailable, freeBytes: () => HOST.freeBytes, mirrorFuture: () => 0, ...over,
})

describe('capacity admission formula', () => {
  it('computes the memory headroom as max(512 MiB, 10%)', () => {
    expect(memoryHeadroom(HOST.memTotal)).toBe(Math.floor(HOST.memTotal * 0.1))
    expect(memoryHeadroom(HOST.memTotal)).toBeGreaterThan(512 * MiB)
    expect(memoryHeadroom(2 * GiB)).toBe(512 * MiB)
  })

  it('reproduces the revision-11 example table on the measured host', () => {
    const base = { memTotal: HOST.memTotal, memAvailable: HOST.memAvailable, freeBytes: HOST.freeBytes }
    // No mirrors: 1st, 2nd, 3rd admitted, 4th refused by memory.
    expect(decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 0 }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 1, activeMemoryBytes: 1 * GiB, activeDiskBytes: 384 * MiB, mirrorFuture: 0 }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 2, activeMemoryBytes: 2 * GiB, activeDiskBytes: 768 * MiB, mirrorFuture: 0 }).admitted).toBe(false)
    // One mirror: 1st admitted, 2nd admitted, 3rd refused.
    expect(decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 256 * MiB }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 1, activeMemoryBytes: 1 * GiB, activeDiskBytes: 384 * MiB, mirrorFuture: 256 * MiB }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 2, activeMemoryBytes: 2 * GiB, activeDiskBytes: 768 * MiB, mirrorFuture: 256 * MiB }).admitted).toBe(false)
    // Two mirrors: 1st and 2nd admitted, 3rd refused by memory.
    expect(decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 512 * MiB }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 1, activeMemoryBytes: 1 * GiB, activeDiskBytes: 384 * MiB, mirrorFuture: 512 * MiB }).admitted).toBe(true)
    expect(decideAdmission({ ...base, activeOperations: 2, activeMemoryBytes: 2 * GiB, activeDiskBytes: 768 * MiB, mirrorFuture: 512 * MiB }).admitted).toBe(false)
  })

  it('refuses on the exact-full disk boundary and admits one byte below', () => {
    const headroom = memoryHeadroom(HOST.memTotal)
    const memoryAvailable = 4 * GiB + headroom
    const exactDiskRequired = CAPACITY.operationDiskReserveBytes + CAPACITY.diskHeadroomBytes + CAPACITY.bookkeepingReserveBytes
    const facts = { activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 0, memTotal: HOST.memTotal, memAvailable: memoryAvailable }
    expect(decideAdmission({ ...facts, freeBytes: exactDiskRequired }).admitted).toBe(false)
    expect(decideAdmission({ ...facts, freeBytes: exactDiskRequired + 1 }).admitted).toBe(true)
    expect(decideAdmission({ ...facts, freeBytes: exactDiskRequired - 1 }).admitted).toBe(false)
  })

  it('refuses on the exact memory boundary and admits one byte below', () => {
    const headroom = memoryHeadroom(HOST.memTotal)
    const exact = CAPACITY.memoryReserveBytes + headroom
    const facts = { activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 0, memTotal: HOST.memTotal, freeBytes: 10 * GiB }
    expect(decideAdmission({ ...facts, memAvailable: exact }).admitted).toBe(true)
    expect(decideAdmission({ ...facts, memAvailable: exact - 1 }).admitted).toBe(false)
  })

  it('enforces the hard concurrency cap', () => {
    const facts = { activeMemoryBytes: 0, activeDiskBytes: 0, mirrorFuture: 0, memTotal: 64 * GiB, memAvailable: 60 * GiB, freeBytes: 100 * GiB }
    expect(decideAdmission({ ...facts, activeOperations: 3 }).admitted).toBe(true)
    expect(decideAdmission({ ...facts, activeOperations: 4 }).admitted).toBe(false)
  })

  it('keeps disk reservation across children and releases it only with releaseOperation', () => {
    const capacity = new SandboxCapacity(probes())
    capacity.reserveOperation('op-1')
    capacity.reserveChild('op-1')
    expect(capacity.activeOperations).toBe(1)
    expect(capacity.activeDiskBytes).toBe(384 * MiB)
    expect(capacity.activeMemoryBytes).toBe(1 * GiB)
    capacity.releaseChild('op-1')
    // The disk reservation remains while the operation's retained files may still exist.
    expect(capacity.activeDiskBytes).toBe(384 * MiB)
    expect(capacity.activeMemoryBytes).toBe(0)
    capacity.reserveChild('op-1')
    expect(capacity.activeMemoryBytes).toBe(1 * GiB)
    capacity.releaseChild('op-1')
    capacity.releaseOperation('op-1')
    expect(capacity.activeOperations).toBe(0)
    expect(capacity.activeDiskBytes).toBe(0)
    expect(capacity.activeMemoryBytes).toBe(0)
  })

  it('refuses an operation when memory or disk does not fit and does not reserve on refusal', () => {
    let available = 2 * GiB
    const tight = new SandboxCapacity(probes({ memAvailable: () => available, freeBytes: () => 4 * GiB }))
    expect(() => tight.reserveChild('missing')).toThrow(/no disk reservation/)
    tight.reserveOperation('op-1')
    expect(tight.activeOperations).toBe(1)
    expect(() => tight.reserveOperation('op-1')).toThrow(/already holds/)
    // External pressure appears before the first child starts: the child is refused and memory is not reserved.
    available = 1 * GiB
    expect(() => tight.reserveChild('op-1')).toThrow(ResourceBudgetError)
    expect(tight.activeMemoryBytes).toBe(0)
    // A candidate operation is refused when memory is too low, and nothing is reserved.
    tight.releaseOperation('op-1')
    expect(() => tight.reserveOperation('op-2')).toThrow(ResourceBudgetError)
    expect(tight.activeOperations).toBe(0)
  })

  it('allows at most one active operation per Assignment', () => {
    const capacity = new SandboxCapacity(probes())
    capacity.reserveOperation('op-1', 'assignment-a')
    capacity.reserveOperation('op-2', 'assignment-b')
    expect(() => capacity.reserveOperation('op-3', 'assignment-a')).toThrow(/already active for Assignment assignment-a/)
    capacity.releaseOperation('op-1')
    expect(() => capacity.reserveOperation('op-3', 'assignment-a')).not.toThrow()
    // Unscoped reservations keep working for callers that do not pass an Assignment.
    capacity.reserveOperation('op-4')
    expect(capacity.activeOperations).toBe(3)
  })

  it('makes new admissions fail when mirrorFuture grows', () => {
    let mirrors = 0
    const capacity = new SandboxCapacity(probes({ mirrorFuture: () => mirrors * 256 * MiB, freeBytes: () => 1_200 * MiB }))
    capacity.reserveOperation('op-1')
    mirrors = 1
    // 256 + 384 + 256 + 64 = 960 < 1200, but with op-1 active: 256+384+384+256+64 = 1344 >= 1200.
    expect(() => capacity.reserveOperation('op-2')).toThrow(ResourceBudgetError)
    capacity.releaseOperation('op-1')
    mirrors = 0
    expect(() => capacity.reserveOperation('op-3')).not.toThrow()
  })

  it('blocks every admission and child while degraded, until unblocked', () => {
    const capacity = new SandboxCapacity(probes())
    capacity.reserveOperation('op-1')
    capacity.block('scope termination was not confirmed')
    expect(capacity.blockedReason).toBe('scope termination was not confirmed')
    expect(capacity.admission()).toMatchObject({ admitted: false })
    expect(capacity.pressureOk()).toMatch(/degraded/)
    expect(() => capacity.reserveOperation('op-2')).toThrow(ResourceBudgetError)
    expect(() => capacity.reserveChild('op-1')).toThrow(ResourceBudgetError)
    capacity.unblock()
    expect(capacity.blockedReason).toBeUndefined()
    expect(() => capacity.reserveChild('op-1')).not.toThrow()
    capacity.releaseChild('op-1')
    capacity.releaseOperation('op-1')
  })

  it('reads real /proc/meminfo values', () => {
    const info = readMemInfo()
    expect(info.total).toBeGreaterThan(0)
    expect(info.available).toBeGreaterThan(0)
    expect(info.available).toBeLessThanOrEqual(info.total)
  })
})

/**
 * `node:fs` behind the writer's `BindingFs` seam (design §4): the production calls, and the only place this feature touches
 * the file system. It also holds the one diagnostic probe the writer uses in tests — a `BindingFs` that fails the write or
 * the rename after N successful calls — so the atomic-failure path (§7 row 23) is exercised without filling a disk.
 */
import { closeSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs'
import type { BindingFs, FileStat } from './file.ts'

/** The stat fields the contract reads, taken from a `node:fs` `Stats` without following a final symlink. */
export function statOf(stats: Stats): FileStat {
  return { isFile: stats.isFile(), isDirectory: stats.isDirectory(), isSymbolicLink: stats.isSymbolicLink(), uid: stats.uid, mode: stats.mode, size: stats.size }
}

/** The production file system calls: the same `node:fs` functions `src/app/guarded-fs.ts` and `src/app/audit.ts` use. */
export const nodeBindingFs: BindingFs = {
  lstat: path => statOf(lstatSync(path)),
  fstat: fd => statOf(fstatSync(fd)),
  open: (path, flags, mode) => openSync(path, flags, mode),
  close: fd => closeSync(fd),
  write: (fd, data) => writeSync(fd, data),
  fsync: fd => fsyncSync(fd),
  read: (fd, max) => { const buffer = Buffer.alloc(max); const read = readSync(fd, buffer, 0, max, 0); return buffer.subarray(0, read) },
  rename: (from, to) => renameSync(from, to),
  unlink: path => unlinkSync(path),
  mkdir: (path, mode) => mkdirSync(path, { mode }),
}

/**
 * A `BindingFs` over the production calls in which every call whose name is in `failing` throws once `after` successful
 * calls of the whole session have happened. `ENOSPC` for a write, `EIO` for a rename: the reasons the atomic-failure rows
 * inject (§7 row 23).
 */
export function failingFs(failing: ReadonlySet<keyof BindingFs>, after: number, code = 'ENOSPC'): BindingFs {
  let calls = 0
  const wrap = <K extends keyof BindingFs>(name: K): BindingFs[K] => ((...args: Parameters<BindingFs[K]>) => {
    if (failing.has(name) && calls >= after) throw Object.assign(new Error(`${code}: injected ${name} failure`), { code })
    calls++
    return (nodeBindingFs[name] as (...values: Parameters<BindingFs[K]>) => ReturnType<BindingFs[K]>)(...args)
  }) as BindingFs[K]
  return { lstat: wrap('lstat'), fstat: wrap('fstat'), open: wrap('open'), close: wrap('close'), write: wrap('write'), fsync: wrap('fsync'),
    read: wrap('read'), rename: wrap('rename'), unlink: wrap('unlink'), mkdir: wrap('mkdir') }
}

/** A `BindingFs` that fails the `nth` call of one function only, leaving every other call to the production implementation. */
export function failAt(name: keyof BindingFs, nth: number, code = 'ENOSPC'): BindingFs {
  let seen = 0
  return { ...nodeBindingFs,
    [name]: (...args: never[]) => {
      if (++seen === nth) throw Object.assign(new Error(`${code}: injected ${String(name)} failure`), { code })
      return (nodeBindingFs[name] as (...values: never[]) => unknown)(...args)
    } } as BindingFs
}

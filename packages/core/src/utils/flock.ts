/**
 * Advisory file lock via libc flock(2), the same primitive the grok CLI uses on `auth.json.lock`.
 * Used so a token write-back cannot interleave with a concurrent grok write.
 */

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

// Same values on macOS and Linux
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type FlockFn = (fd: number, op: number) => number;
let _flock: FlockFn | null | undefined;

function loadFlock(): FlockFn | null {
  if (_flock !== undefined) return _flock;
  const libNames = process.platform === "darwin" ? ["libc.dylib", "libSystem.B.dylib"] : ["libc.so.6", "libc.so"];
  for (const name of libNames) {
    try {
      const lib = dlopen(name, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
      _flock = lib.symbols.flock as FlockFn;
      return _flock;
    } catch {
      /* try next */
    }
  }
  _flock = null;
  return null;
}

/**
 * Take an exclusive flock on `lockPath` (created with mode 0600 if missing), polling until `timeoutMs`.
 * Returns a release function, or null if the lock could not be taken in time or flock is unavailable.
 */
export async function acquireFileLock(lockPath: string, timeoutMs: number): Promise<(() => void) | null> {
  const flock = loadFlock();
  if (!flock) return null;
  let fd: number;
  try {
    fd = openSync(lockPath, "a", 0o600);
  } catch {
    return null;
  }
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
      return () => {
        try {
          flock(fd, LOCK_UN);
        } finally {
          closeSync(fd);
        }
      };
    }
    if (Date.now() >= deadline) {
      closeSync(fd);
      return null;
    }
    await Bun.sleep(50);
  }
}

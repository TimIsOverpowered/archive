import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { extractErrorDetails } from '../../utils/error.ts';
import type { AppLogger } from '../../utils/logger.ts';

const CHUNK_SIZE = 1024 * 1024;

/**
 * Suffix appended to a destination while it is being written. The final file
 * is only renamed into place once the copy/conversion has fully completed, so
 * a crashed or interrupted write leaves a `*.part` file rather than a truncated
 * final file. Deliberately distinct from the segment-level `.tmp` suffix used by
 * the HLS downloader so the two cleanup paths never collide.
 */
export const PART_SUFFIX = '.part';

export interface AtomicCopyFileOptions {
  log: AppLogger;
  /**
   * Invoked on every data chunk with the running byte count and the total
   * source size. Use it to drive progress reporting.
   */
  onProgress?: (bytesCopied: number, totalBytes: number) => void;
}

/**
 * Atomically promotes a fully-written `partPath` to `finalPath`, replacing any
 * existing file at `finalPath`.
 *
 * On POSIX, `fs.rename` atomically overwrites the destination in a single
 * syscall. On Windows, `fs.rename` cannot overwrite an existing file (it throws
 * EPERM), so the existing destination is removed first. Either way, `finalPath`
 * always holds a complete file — never a partial one.
 */
export async function atomicReplaceFile(partPath: string, finalPath: string): Promise<void> {
  if (process.platform === 'win32') {
    await fsPromises.unlink(finalPath).catch(() => {});
  }
  await fsPromises.rename(partPath, finalPath);
}

/**
 * Atomically copies a single file from `source` to `dest`.
 *
 * Streams into `<dest>.part`, verifies the written byte size matches the source,
 * then renames into place. The destination therefore never exists in a partial
 * state: an interrupted copy leaves a `*.part` file, never a truncated final
 * file. Any failure (including a size mismatch) unlinks the `.part` and rethrows.
 */
export async function atomicCopyFile(source: string, dest: string, options: AtomicCopyFileOptions): Promise<void> {
  const { log, onProgress } = options;

  const partPath = `${dest}${PART_SUFFIX}`;
  const sourceSize = (await fsPromises.stat(source)).size;

  await fsPromises.mkdir(path.dirname(dest), { recursive: true });

  try {
    let bytesCopied = 0;
    await new Promise<void>((resolve, reject) => {
      const readStream = fs.createReadStream(source, { highWaterMark: CHUNK_SIZE });
      const writeStream = fs.createWriteStream(partPath);

      readStream.on('data', (chunk: Buffer) => {
        bytesCopied += chunk.length;
        if (onProgress) {
          onProgress(bytesCopied, sourceSize);
        }
      });
      readStream.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      readStream.pipe(writeStream);
    });

    const writtenSize = (await fsPromises.stat(partPath)).size;
    if (writtenSize !== sourceSize) {
      throw new Error(`Atomic copy size mismatch: source=${sourceSize}B, written=${writtenSize}B`);
    }

    await atomicReplaceFile(partPath, dest);
  } catch (err) {
    await fsPromises.unlink(partPath).catch(() => {});
    const details = extractErrorDetails(err);
    log.warn({ source, dest, error: details.message }, 'Atomic copy failed');
    throw err;
  }

  log.debug({ source, dest, size: sourceSize }, 'File copied atomically');
}

/**
 * Moves `source` to `dest`. When both are on the same filesystem this is a single
 * rename: instant, and it never needs a second copy's worth of free space. Across
 * filesystems it falls back to atomicCopyFile and leaves the source for the caller
 * to delete. Returns true when the source was moved (no longer exists).
 *
 * Idempotent for retries: if the source is already gone but `dest` exists, a
 * previous attempt already moved it.
 */
export async function moveOrCopyFile(source: string, dest: string, options: AtomicCopyFileOptions): Promise<boolean> {
  const { log, onProgress } = options;
  await fsPromises.mkdir(path.dirname(dest), { recursive: true });

  let sourceStat: fs.Stats;
  try {
    sourceStat = await fsPromises.stat(source);
  } catch (err) {
    const destExists = await fsPromises
      .stat(dest)
      .then(() => true)
      .catch(() => false);
    if (destExists) {
      log.info({ source, dest }, 'Source already moved to destination by a previous attempt');
      return true;
    }
    throw err;
  }

  const destDirStat = await fsPromises.stat(path.dirname(dest));
  if (sourceStat.dev === destDirStat.dev) {
    try {
      await atomicReplaceFile(source, dest);
      onProgress?.(sourceStat.size, sourceStat.size);
      log.debug({ source, dest, size: sourceStat.size }, 'File moved with rename (same filesystem)');
      return true;
    } catch (err) {
      // EXDEV can still happen with bind mounts / overlay filesystems; fall back to copy.
      log.debug({ source, dest, error: extractErrorDetails(err).message }, 'Rename failed, falling back to copy');
    }
  }

  await atomicCopyFile(source, dest, options);
  return false;
}

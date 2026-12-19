import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { extractErrorDetails } from '../../utils/error.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { atomicCopyFile, moveOrCopyFile } from './atomic-file.ts';

const CHUNK_SIZE = 1024 * 1024;

async function getDirSize(dir: string, excludePath: string | undefined): Promise<number> {
  let size = 0;
  const entries = await fsPromises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (fullPath === excludePath) continue;
    if (entry.isDirectory()) {
      size += await getDirSize(fullPath, excludePath);
    } else {
      try {
        const stat = await fsPromises.stat(fullPath);
        size += stat.size;
      } catch {
        /* ignore */
      }
    }
  }
  return size;
}

async function copyDirRecursive(
  src: string,
  dest: string,
  excludePath: string | undefined,
  onProgress?: (bytesCopied: number, totalBytes: number) => void
): Promise<void> {
  await fsPromises.mkdir(dest, { recursive: true });
  const entries = await fsPromises.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (srcPath === excludePath) continue;
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath, excludePath, onProgress);
    } else {
      let fileBytes = 0;
      await new Promise<void>((resolve, reject) => {
        const readStream = fs.createReadStream(srcPath, { highWaterMark: CHUNK_SIZE });
        const writeStream = fs.createWriteStream(destPath);
        readStream.on('data', (chunk: Buffer) => {
          fileBytes += chunk.length;
        });
        readStream.on('error', reject);
        writeStream.on('error', reject);
        writeStream.on('finish', resolve);
        readStream.pipe(writeStream);
      });
      if (onProgress) {
        onProgress(fileBytes, 0);
      }
    }
  }
}

export interface FinalizeFileOptions {
  filePath: string;
  destPath: string;
  tmpDir?: string;
  saveMP4?: boolean;
  saveHLS?: boolean;
  hlsDestDir?: string;
  excludedPath?: string;
  log: AppLogger;
  onProgress?: (bytesCopied: number, totalBytes: number) => void;
}

/**
 * Copies files from source to destination with streaming I/O and optional progress callback, then cleans up tmpDir.
 * Handles MP4 copy, HLS directory copy, and always deletes tmpDir.
 */
export async function finalizeFile(options: FinalizeFileOptions): Promise<void> {
  const { filePath, destPath, tmpDir, saveMP4 = true, saveHLS, hlsDestDir, excludedPath, log, onProgress } = options;

  // HLS first, MP4 last: the MP4 may be *moved* out of tmpDir (rename), so if the HLS
  // copy fails and the job retries, the MP4 is still where the retry expects it.
  const tmpDirExists =
    tmpDir != null &&
    (await fsPromises
      .access(tmpDir)
      .then(() => true)
      .catch(() => false));

  if ((saveHLS ?? false) === true && hlsDestDir != null && tmpDir != null && !tmpDirExists) {
    // Another finalize for this VOD already moved everything and removed tmp.
    log.info({ tmpDir, hlsDestDir }, 'Tmp dir already gone - HLS was finalized by an earlier run');
  } else if ((saveHLS ?? false) === true && hlsDestDir != null && tmpDir != null) {
    const totalSize = await getDirSize(tmpDir, excludedPath);
    let cumulativeBytes = 0;
    const progressCb =
      onProgress != null
        ? (bytesCopied: number) => {
            cumulativeBytes += bytesCopied;
            onProgress(cumulativeBytes, totalSize);
          }
        : undefined;
    await copyDirRecursive(tmpDir, hlsDestDir, excludedPath, progressCb);
    log.info({ tmpDir, hlsDestDir }, 'Finalized HLS files to storage');
  }

  if (saveMP4) {
    const copyOptions = { log, ...(onProgress != null && { onProgress }) };
    // The source is deleted with tmpDir right after, so a same-filesystem rename is
    // safe and avoids holding two full copies of the VOD on disk.
    const sourceIsInTmpDir = tmpDir != null && path.resolve(filePath).startsWith(path.resolve(tmpDir) + path.sep);
    if (sourceIsInTmpDir) {
      const moved = await moveOrCopyFile(filePath, destPath, copyOptions);
      log.info({ filePath, destPath, moved }, 'Finalized MP4 to storage');
    } else {
      await atomicCopyFile(filePath, destPath, copyOptions);
      log.info({ filePath, destPath }, 'Finalized MP4 to storage');
    }
  }

  if (tmpDir != null) {
    try {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
      log.debug({ tmpDir }, 'Cleaned up tmpDir');
    } catch (err) {
      const details = extractErrorDetails(err);
      log.warn({ tmpDir, error: details.message }, 'Failed to clean up tmpDir');
    }
  }
}

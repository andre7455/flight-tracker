import { randomUUID } from 'node:crypto';
import {
  mkdir, open, rename, unlink,
} from 'node:fs/promises';
import { dirname } from 'node:path';

/** Bounded even if the recording grows after stat; the caller owns the handle.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} maxBytes
 */
export async function readRecording(handle, maxBytes) {
  if ((await handle.stat()).size > maxBytes) throw new RangeError('Recording is too large.');
  const buffer = Buffer.alloc(maxBytes + 1);
  let length = 0;
  const readChunk = async () => {
    if (length >= buffer.length) return;
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
    if (!bytesRead) return;
    length += bytesRead;
    await readChunk();
  };
  await readChunk();
  if (length > maxBytes) throw new RangeError('Recording is too large.');
  return JSON.parse(buffer.subarray(0, length).toString('utf8'));
}

/** Atomic replacement: keep the old recording if writing or syncing fails.
 * @param {string} dataPath
 * @param {unknown} data
 * @param {number} maxBytes
 */
export async function writeRecording(dataPath, data, maxBytes) {
  const temporary = `${dataPath}.${randomUUID()}.tmp`;
  let handle;
  try {
    const content = JSON.stringify(data);
    if (Buffer.byteLength(content) > maxBytes) throw new RangeError('Recording is too large.');
    await mkdir(dirname(dataPath), { recursive: true });
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, dataPath);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

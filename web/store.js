/**
 * Where a finished file lives until you save it.
 *
 * The server mode keeps finished downloads on disk until a TTL sweeps them,
 * which is what lets a row survive a reload. Browser mode gets the same
 * behaviour from the origin private file system: files written there are on
 * the device's disk, not in the tab's heap, so a 400 MB video does not have to
 * be held in memory while it waits to be saved, and it is still there after a
 * refresh.
 *
 * OPFS is not everywhere, and `createWritable` in particular arrived late on
 * Safari, so every call degrades to an in-memory blob rather than failing.
 * That loses the survive-a-reload property and nothing else.
 */
import { BackendError } from './errors.js';

/**
 * Named after the app: the origin private file system belongs to the origin,
 * and a github.io address is one origin for every project site of the account.
 * A folder called "downloads" was anybody's, and the sweep below would have
 * deleted their files too.
 */
const FOLDER = 'siphon-downloads';
const LEGACY_FOLDER = 'downloads';
/** Where app.js keeps its list of downloads. */
const QUEUE_KEY = 'siphon:queue';
const memory = new Map();

/**
 * A write this device refused, said as what it is. Left as the browser's own
 * error, a full disk half-way through a video was taken for a cut connection:
 * the download was asked for again, four times, and the row then blamed the
 * network and told the person to wait for a steadier one.
 */
function notKept(error) {
  const full = error?.name === 'QuotaExceededError';
  return new BackendError(full ? 'There is not enough room on this device to keep that file.' : 'This device would not store that file.', {
    hint: full
      ? 'Clear the finished downloads here, free some space, or pick a lower quality, then try again.'
      : `The browser said: ${error?.message || error}.`,
    retryable: false,
  });
}
let directoryPromise = null;

async function directory() {
  if (!navigator.storage?.getDirectory) return null;
  if (!directoryPromise) {
    directoryPromise = navigator.storage
      .getDirectory()
      .then(async (root) => {
        const folder = await root.getDirectoryHandle(FOLDER, { create: true });
        await adoptLegacy(root, folder);
        return folder;
      })
      .catch(() => null);
  }
  return directoryPromise;
}

/**
 * Bring finished downloads kept by an earlier version into our folder.
 *
 * Only the files a saved row names move: that is the one proof they are ours.
 * A name that merely looks like one of our ids — `b-roll-2025` does — may be
 * another site's, and moving it took it from them and gave it to the sweep.
 * Anything doubtful stays where it is, and so does the folder itself.
 * Best-effort and idempotent: a file that cannot be moved stays behind, and a
 * moved one is no longer there to be moved again.
 */
async function adoptLegacy(root, folder) {
  const ours = savedIds();
  if (ours.size === 0) return;
  let legacy;
  try {
    legacy = await root.getDirectoryHandle(LEGACY_FOLDER);
  } catch {
    return;
  }
  if (!legacy.entries) return;
  try {
    for await (const [name, handle] of legacy.entries()) {
      if (handle.kind !== 'file' || !ours.has(name)) continue;
      try {
        const file = await handle.getFile();
        const target = await folder.getFileHandle(name, { create: true });
        const writable = await target.createWritable();
        await writable.write(file);
        await writable.close();
        await legacy.removeEntry(name);
      } catch {
        /* quota, or no createWritable: left in place, and tried again next time */
      }
    }
  } catch {
    /* iterating is best-effort */
  }
}

/** The ids of the device downloads in the saved list; none when it cannot be read. */
function savedIds() {
  try {
    const rows = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return new Set(rows.map((row) => String(row?.id || '')).filter((id) => id.startsWith('b-')));
  } catch {
    return new Set();
  }
}

/** Keys come from queue entries, which are ours, but a path separator would still escape. */
const safeKey = (key) => String(key).replace(/[^\w.-]/g, '_');

/**
 * Keep a finished file.
 *
 * @returns {Promise<boolean>} whether it went to disk (and so survives a reload)
 */
export async function put(key, blob) {
  const folder = await directory();
  if (folder) {
    try {
      const handle = await folder.getFileHandle(safeKey(key), { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch {
      /* quota, or a browser without createWritable — fall through */
    }
  }
  memory.set(key, blob);
  return false;
}

/**
 * Keep a file that is still arriving, without ever holding it whole.
 *
 * `put` takes a Blob, which means the caller already has the entire video in
 * the tab's heap — fine for a four-minute song, not for a two-hour film on a
 * phone. A writer takes it chunk by chunk straight to disk instead, so the
 * heap never holds more than whatever just came off the socket.
 *
 * `reset` exists because a download can be told to start over mid-flight (a
 * host that ignores a resume and sends the file again); the bytes written so
 * far then have to go, or the file would be its own prefix plus itself.
 *
 * Degrades to memory exactly as `put` does, so a browser without
 * `createWritable` still works — it just loses the not-in-the-heap property
 * that is the whole point.
 *
 * @returns {Promise<{onDisk: boolean, write: (chunk: Uint8Array) => Promise<void>,
 *   reset: () => Promise<void>, done: (mime?: string) => Promise<Blob>, abort: () => Promise<void>}>}
 */
export async function writer(key) {
  const folder = await directory();
  if (folder) {
    try {
      const handle = await folder.getFileHandle(safeKey(key), { create: true });
      let writable = await handle.createWritable();
      return {
        onDisk: true,
        async write(chunk) {
          await writable.write(chunk).catch((error) => {
            throw notKept(error);
          });
        },
        async reset() {
          // Aborted, not closed: close commits the bytes to the file, and a
          // reload before this attempt finished brought the first attempt's
          // back as a finished download — "Ready", and a part of the video.
          await writable.abort().catch(() => {});
          writable = await handle.createWritable();
        },
        async done(mime = '') {
          // The last bytes are committed here, and can be refused here too.
          await writable.close().catch(async (error) => {
            await folder.removeEntry(safeKey(key)).catch(() => {});
            throw notKept(error);
          });
          const file = await handle.getFile();
          // `slice` with a type is a view, not a copy: the bytes stay on disk
          // and the tab gets something it can name and hand over.
          return mime ? file.slice(0, file.size, mime) : file;
        },
        async abort() {
          await writable.abort?.().catch(() => {});
          await folder.removeEntry(safeKey(key)).catch(() => {});
        },
      };
    } catch {
      /* quota, or a browser without createWritable — fall through to memory */
    }
  }

  let parts = [];
  return {
    onDisk: false,
    async write(chunk) {
      parts.push(chunk);
    },
    async reset() {
      parts = [];
    },
    async done(mime = '') {
      const blob = new Blob(parts, mime ? { type: mime } : undefined);
      parts = [];
      memory.set(key, blob);
      return blob;
    },
    async abort() {
      parts = [];
      memory.delete(key);
    },
  };
}

/** @returns {Promise<Blob|null>} */
export async function get(key) {
  if (memory.has(key)) return memory.get(key);
  const folder = await directory();
  if (!folder) return null;
  try {
    const handle = await folder.getFileHandle(safeKey(key));
    const file = await handle.getFile();
    // A writer creates its file before the first byte and commits the bytes
    // only on close, so a download cut off by a reload leaves an empty file
    // behind — which is not a finished one. Handing it back would redraw the
    // row as "Ready" with a Save button for zero bytes.
    return file.size > 0 ? file : null;
  } catch {
    return null;
  }
}

export async function drop(key) {
  memory.delete(key);
  const folder = await directory();
  if (!folder) return;
  await folder.removeEntry(safeKey(key)).catch(() => {});
}

/**
 * Delete anything older than the TTL.
 *
 * Without this the origin accumulates every video ever downloaded until the
 * browser evicts the whole origin's storage — which on iOS takes the settings
 * and the queue with it.
 */
export async function sweep(ttlMs) {
  const folder = await directory();
  if (!folder?.entries) return;
  const cutoff = Date.now() - ttlMs;
  try {
    for await (const [name, handle] of folder.entries()) {
      if (handle.kind !== 'file') continue;
      const file = await handle.getFile().catch(() => null);
      if (!file || file.lastModified > cutoff) continue;
      await folder.removeEntry(name).catch(() => {});
    }
  } catch {
    /* iterating is best-effort; a failure just means a later sweep tries again */
  }
}

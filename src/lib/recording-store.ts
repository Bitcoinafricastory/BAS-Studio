// Keeps a recording in the browser's own storage (IndexedDB) while it is being made, one
// 10-second piece at a time. A refresh, a crash or a closed tab then loses at most the last
// few seconds, and Studio offers the recording back the next time the Record tab opens.
// Nothing here leaves the computer.

export interface StoredRecording {
  id: string;
  title: string;
  mime: string;
  startedAt: number;
  seconds: number;
  downloaded: boolean;
}

const DB = "bas-studio-recordings";
const META = "recordings";
const PIECES = "pieces";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "id" });
      // Key: [recording id, piece number], so a recording's pieces come back in order.
      if (!db.objectStoreNames.contains(PIECES)) db.createObjectStore(PIECES);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(stores: string[], mode: IDBTransactionMode, run: (t: IDBTransaction) => T | Promise<T>): Promise<T> {
  const db = await open();
  try {
    const t = db.transaction(stores, mode);
    const done = new Promise<void>((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
    const result = await run(t);
    await done;
    return result;
  } finally {
    db.close();
  }
}

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const range = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export async function startRecording(meta: Omit<StoredRecording, "seconds" | "downloaded">): Promise<void> {
  await tx([META], "readwrite", (t) => {
    t.objectStore(META).put({ ...meta, seconds: 0, downloaded: false });
  });
}

export async function addPiece(id: string, index: number, piece: Blob, seconds: number): Promise<void> {
  await tx([META, PIECES], "readwrite", async (t) => {
    t.objectStore(PIECES).put(piece, [id, index]);
    const meta = await req(t.objectStore(META).get(id) as IDBRequest<StoredRecording | undefined>);
    if (meta) t.objectStore(META).put({ ...meta, seconds });
  });
}

export async function markDownloaded(id: string): Promise<void> {
  await tx([META], "readwrite", async (t) => {
    const meta = await req(t.objectStore(META).get(id) as IDBRequest<StoredRecording | undefined>);
    if (meta) t.objectStore(META).put({ ...meta, downloaded: true });
  });
}

export async function removeRecording(id: string): Promise<void> {
  await tx([META, PIECES], "readwrite", (t) => {
    t.objectStore(META).delete(id);
    t.objectStore(PIECES).delete(range(id));
  });
}

/** Recordings still in the browser, newest first. */
export async function listRecordings(): Promise<StoredRecording[]> {
  const all = await tx([META], "readonly", (t) => req(t.objectStore(META).getAll() as IDBRequest<StoredRecording[]>));
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

/** The whole recording as one audio file, or null if none of it was kept. */
export async function loadRecording(id: string): Promise<Blob | null> {
  const meta = (await listRecordings()).find((r) => r.id === id);
  const pieces = await tx([PIECES], "readonly", (t) => req(t.objectStore(PIECES).getAll(range(id)) as IDBRequest<Blob[]>));
  if (!meta || pieces.length === 0) return null;
  return new Blob(pieces, { type: meta.mime });
}

/** Saves a file to the computer's Downloads folder (or wherever the browser saves downloads). */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the browser time to start reading the file before letting it go.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** e.g. meeting-with-monraj-2026-12-03-1534.webm */
export function recordingFilename(title: string, startedAt: number, mime: string): string {
  const d = new Date(startedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const slug = title
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .slice(0, 60);
  const ext = mime.includes("mp4") ? "m4a" : "webm";
  return `${slug || "recording"}-${stamp}.${ext}`;
}

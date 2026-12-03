// Talks to the BAS Studio helper (helper/bas-studio-helper.mjs) running on the editor's Mac.
// The online Studio can't run Whisper, so the browser sends audio or a link straight to the
// helper on this computer instead of to Vercel. Used only when Studio is the hosted copy.
//
// Each transcription is a job on the Mac. It keeps running if the page is refreshed: the page
// remembers the job's id and picks it back up, with its progress.

const DEFAULT_HELPER = "http://127.0.0.1:47321";
// For testing a second helper on another port: localStorage "bas-studio-helper-url".
const helperUrl = () => {
  try {
    const u = localStorage.getItem("bas-studio-helper-url");
    if (u && /^http:\/\/127\.0\.0\.1:\d+$/.test(u)) return u;
  } catch {}
  return DEFAULT_HELPER;
};

export interface HelperJob {
  id: string;
  kind: "youtube" | "xspace" | "file" | "recording";
  label: string;
  status: "waiting" | "downloading" | "transcribing" | "done" | "error" | "cancelled";
  percent: number | null;
  doneSec: number | null;
  totalSec: number | null;
  text?: string;
  words?: number;
  error: string;
  savedTo: string;
  startedAt: string;
  finishedAt: string;
}

export interface HelperResult {
  text: string;
  method: "whisper";
  folder?: string;
}

const NOT_RUNNING =
  "Studio couldn’t reach the BAS helper on your Mac, which does the transcribing for the online Studio. " +
  "Use Studio on your Mac with the helper installed (bash helper/install.sh in the BAS-Studio folder). " +
  "If Chrome asked whether bas-studio.vercel.app may reach devices on your local network, choose Allow.";

const OLD_HELPER = "The BAS helper on your Mac needs updating: run bash helper/install.sh in the BAS-Studio folder.";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${helperUrl()}${path}`, init);
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const data = await res.json().catch(() => ({ error: `The helper answered with error ${res.status}.` }));
  if (res.status === 404 && path.startsWith("/jobs") && data.error === "Not found") throw new Error(OLD_HELPER);
  if (!res.ok) throw new Error(data.error || "Transcription failed");
  return data as T;
}

/** Sends an audio or video file to the Mac and starts transcribing it. With saveAs, it's kept as a meeting. */
export function startFileJob(file: Blob, opts: { name: string; language?: string; saveAs?: string }): Promise<HelperJob> {
  const q = new URLSearchParams({ name: opts.name, language: opts.language || "en" });
  if (opts.saveAs !== undefined) {
    q.set("save", "meeting");
    q.set("title", opts.saveAs);
  }
  return call(`/jobs/file?${q}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
}

/** Starts downloading and transcribing a YouTube video or an X Space replay on the Mac. */
export function startLinkJob(url: string, language = "en"): Promise<HelperJob> {
  return call("/jobs/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url, language }) });
}

export const getJob = (id: string) => call<HelperJob>(`/jobs/${id}`);
export const listJobs = () => call<{ jobs: HelperJob[] }>("/jobs").then((d) => d.jobs);
export const cancelJob = (id: string) => call<HelperJob>(`/jobs/${id}`, { method: "DELETE" });

/** Checks on a job every two seconds until it finishes, reporting progress as it goes. */
export async function followJob(id: string, onUpdate: (job: HelperJob) => void): Promise<HelperResult> {
  for (;;) {
    const job = await getJob(id);
    onUpdate(job);
    if (job.status === "done") return { text: job.text || "", method: "whisper", ...(job.kind === "recording" ? { folder: job.savedTo } : {}) };
    if (job.status === "error") throw new Error(job.error || "Transcription failed");
    if (job.status === "cancelled") throw new Error("Stopped.");
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const clock = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
};

/** One line for the screen, e.g. "Transcribing on your Mac: 12:30 of 2:08:49 (10%)". */
export function progressText(job: HelperJob): string {
  switch (job.status) {
    case "waiting":
      return "Waiting on your Mac for another transcription to finish…";
    case "downloading":
      return `Downloading the audio to your Mac${job.percent ? `: ${job.percent}%` : "…"}`;
    case "transcribing":
      if (job.totalSec && job.doneSec) return `Transcribing on your Mac: ${clock(job.doneSec)} of ${clock(job.totalSec)} (${job.percent ?? 0}%)`;
      return `Transcribing on your Mac${job.totalSec ? ` (${clock(job.totalSec)} of audio)` : ""}. Starting…`;
    default:
      return "";
  }
}

// The page remembers which job each tab is waiting on, so a refresh can pick it back up.
const KEY = "bas-studio-helper-jobs";
export function rememberJob(slot: string, id: string | null) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (id) all[slot] = id;
    else delete all[slot];
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {}
}
export function rememberedJobs(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "{}");
  } catch {
    return {};
  }
}

/** True when Studio is the hosted copy (so transcription goes to the helper). */
export async function isHostedStudio(): Promise<boolean> {
  try {
    const res = await fetch("/api/transcribe");
    const data = await res.json();
    return data.local === false;
  } catch {
    return false;
  }
}

export interface SavedTranscript {
  id: string;
  title: string;
  kind: "youtube" | "xspace" | "file" | "recording";
  words: number;
  savedAt: string;
}

/** Every transcript saved on the Mac (helper version 3 and later), newest first. */
export const listTranscripts = () => call<{ transcripts: SavedTranscript[] }>("/transcripts").then((d) => d.transcripts);
export const getTranscript = (id: string) =>
  call<{ id: string; title: string; text: string }>(`/transcripts/text?${new URLSearchParams({ id })}`);

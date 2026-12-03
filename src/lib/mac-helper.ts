// Talks to the BAS Studio helper (helper/bas-studio-helper.mjs) running on the editor's Mac.
// The online Studio can't run Whisper, so the browser sends audio or a link straight to the
// helper on this computer instead of to Vercel. Used only when Studio is the hosted copy.

export const HELPER_URL = "http://127.0.0.1:47321";

export interface HelperResult {
  text: string;
  method: "whisper";
  folder?: string;
}

const NOT_RUNNING =
  "Studio couldn’t reach the BAS helper on your Mac, which does the transcribing for the online Studio. " +
  "Use Studio on your Mac with the helper installed (bash helper/install.sh in the BAS-Studio folder). " +
  "If Chrome asked whether bas-studio.vercel.app may reach devices on your local network, choose Allow.";

async function call(path: string, init: RequestInit): Promise<HelperResult> {
  let res: Response;
  try {
    res = await fetch(`${HELPER_URL}${path}`, init);
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const data = await res.json().catch(() => ({ error: `The helper answered with error ${res.status}.` }));
  if (!res.ok) throw new Error(data.error || "Transcription failed");
  return data as HelperResult;
}

/** Transcribes an audio or video file. With saveAs, the helper keeps it in the meetings folder. */
export function helperTranscribeFile(
  file: Blob,
  opts: { name: string; language?: string; saveAs?: string },
): Promise<HelperResult> {
  const q = new URLSearchParams({ name: opts.name, language: opts.language || "en" });
  if (opts.saveAs !== undefined) {
    q.set("save", "meeting");
    q.set("title", opts.saveAs);
  }
  return call(`/transcribe/file?${q}`, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
}

/** Downloads and transcribes a YouTube video or an X Space replay on the Mac. */
export function helperTranscribeLink(url: string, language = "en"): Promise<HelperResult> {
  return call("/transcribe/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url, language }),
  });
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

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Circle, Download, Loader2, Pause, Play, Square, FolderOpen } from "lucide-react";
import {
  followJob,
  getJob,
  getTranscript,
  listTranscripts,
  progressText,
  rememberJob,
  rememberedJobs,
  startFileJob,
  type HelperJob,
  type SavedTranscript,
} from "@/lib/mac-helper";
import MacTranscripts from "./MacTranscripts";
import {
  addPiece,
  downloadBlob,
  listRecordings,
  loadRecording,
  markDownloaded,
  recordingFilename,
  removeRecording,
  startRecording,
  type StoredRecording,
} from "@/lib/recording-store";

interface Saved {
  id: string;
  title: string;
  createdAt: string;
  hasTranscript: boolean;
}

const fmtTime = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
};

export default function Recorder({
  onTranscript,
  onError,
}: {
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [language, setLanguage] = useState("en");
  const [withTab, setWithTab] = useState(false);
  const [phase, setPhase] = useState<"idle" | "recording" | "paused" | "recorded" | "transcribing">("idle");
  const [seconds, setSeconds] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [saved, setSaved] = useState<Saved[]>([]);
  // null until the server says. false on the hosted Studio, which can't save or transcribe recordings.
  const [local, setLocal] = useState<boolean | null>(null);
  // The file name the finished recording was saved under, shown under the player.
  const [savedAs, setSavedAs] = useState("");
  // Recordings left in the browser by a refresh, crash or closed tab.
  const [leftovers, setLeftovers] = useState<StoredRecording[]>([]);
  // Progress of a transcription running on the Mac (hosted Studio only).
  const [macProgress, setMacProgress] = useState("");
  // Meetings transcribed on the Mac, listed on the hosted Studio.
  const [macSaved, setMacSaved] = useState<SavedTranscript[]>([]);

  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const streams = useRef<MediaStream[]>([]);
  const ctx = useRef<AudioContext | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const current = useRef<{ id: string; title: string; startedAt: number; mime: string } | null>(null);
  const pieceCount = useRef(0);
  const secondsRef = useRef(0);
  secondsRef.current = seconds;

  const loadSaved = useCallback(async () => {
    try {
      const res = await fetch("/api/meetings");
      const data = await res.json();
      if (res.ok) {
        setSaved(data.meetings);
        setLocal(data.local !== false);
        if (data.local === false) {
          listTranscripts()
            .then((all) => setMacSaved(all.filter((t) => t.kind === "recording")))
            .catch(() => {});
        }
      }
    } catch {}
  }, []);

  const loadLeftovers = useCallback(async () => {
    try {
      const all = await listRecordings();
      setLeftovers(all.filter((r) => r.id !== current.current?.id));
    } catch {} // private windows can block browser storage; recording still works without it
  }, []);

  useEffect(() => {
    loadSaved();
    loadLeftovers();
  }, [loadSaved, loadLeftovers]);

  // Ask before leaving the page while a recording is running.
  useEffect(() => {
    if (phase !== "recording" && phase !== "paused") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [phase]);

  const releaseDevices = useCallback(() => {
    streams.current.forEach((s) => s.getTracks().forEach((t) => t.stop()));
    streams.current = [];
    ctx.current?.close().catch(() => {});
    ctx.current = null;
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);

  // Never leave the microphone running if the person navigates away mid-recording.
  useEffect(() => () => releaseDevices(), [releaseDevices]);
  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  async function start() {
    onError("");
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      streams.current = [mic];
      let recordStream: MediaStream = mic;

      if (withTab) {
        // Chrome/Edge only: the person picks the meeting tab and ticks "Also share tab audio".
        const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        streams.current.push(display);
        if (display.getAudioTracks().length === 0) {
          throw new Error("No audio came from the shared tab. Share again and tick “Also share tab audio”.");
        }
        const ac = new AudioContext();
        ctx.current = ac;
        const dest = ac.createMediaStreamDestination();
        ac.createMediaStreamSource(mic).connect(dest);
        ac.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(dest);
        recordStream = dest.stream;
        // If the meeting tab is closed or sharing stopped, finish the recording cleanly.
        display.getVideoTracks()[0]?.addEventListener("ended", () => stop());
      }

      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((m) => MediaRecorder.isTypeSupported(m));
      // 32 kbps is plenty for speech: an hour is about 14 MB instead of about 55 MB.
      const rec = new MediaRecorder(recordStream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32_000 });
      const session = {
        id: `rec-${Date.now()}`,
        title: title.trim(),
        startedAt: Date.now(),
        mime: rec.mimeType || mime || "audio/webm",
      };
      current.current = session;
      pieceCount.current = 0;
      // Clear out earlier recordings that were already saved to the computer.
      try {
        for (const r of await listRecordings()) if (r.downloaded) await removeRecording(r.id);
        await startRecording(session);
      } catch {}
      loadLeftovers();
      chunks.current = [];
      rec.ondataavailable = (e) => {
        if (!e.data.size) return;
        chunks.current.push(e.data);
        addPiece(session.id, pieceCount.current++, e.data, secondsRef.current).catch(() => {});
      };
      rec.onstop = () => {
        const b = new Blob(chunks.current, { type: session.mime });
        setBlob(b);
        setPreviewUrl(URL.createObjectURL(b));
        setPhase("recorded");
        releaseDevices();
        // Save it to the computer straight away, so it's safe whatever happens next.
        const name = recordingFilename(session.title, session.startedAt, session.mime);
        downloadBlob(b, name);
        setSavedAs(name);
        markDownloaded(session.id).catch(() => {});
      };
      rec.start(10_000); // a piece every 10s, kept in the browser, so a crash loses little
      recorder.current = rec;
      setSeconds(0);
      setBlob(null);
      setSavedAs("");
      setFolder("");
      setPhase("recording");
      timer.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    } catch (err: any) {
      releaseDevices();
      const denied = err?.name === "NotAllowedError";
      onError(
        denied
          ? "Recording was blocked. Allow microphone access (and tab sharing if you chose it) in your browser, then try again."
          : err?.message || "Couldn’t start recording.",
      );
      setPhase("idle");
    }
  }

  function pauseResume() {
    const rec = recorder.current;
    if (!rec) return;
    if (rec.state === "recording") {
      rec.pause();
      if (timer.current) clearInterval(timer.current);
      setPhase("paused");
    } else if (rec.state === "paused") {
      rec.resume();
      timer.current = setInterval(() => setSeconds((s) => s + 1), 1000);
      setPhase("recording");
    }
  }

  function stop() {
    const rec = recorder.current;
    if (rec && rec.state !== "inactive") rec.stop();
  }

  // Runs on the Mac as a job, which carries on through a refresh; the page picks it back up.
  async function transcribeOnMac(start: () => Promise<HelperJob>) {
    const job = await start();
    rememberJob("record", job.id);
    const show = (j: HelperJob) => setMacProgress(progressText(j));
    show(job);
    try {
      return await followJob(job.id, show);
    } finally {
      rememberJob("record", null);
      setMacProgress("");
    }
  }

  useEffect(() => {
    const id = rememberedJobs().record;
    if (!id) return;
    setPhase((p) => (p === "idle" ? "transcribing" : p));
    transcribeOnMac(() => getJob(id))
      .then((data) => {
        setFolder(data.folder || "");
        onTranscript(data.text);
        loadSaved();
      })
      .catch((err) => onError(err.message))
      .finally(() => setPhase((p) => (p === "transcribing" ? (blob ? "recorded" : "idle") : p)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function transcribe() {
    if (!blob) return;
    setPhase("transcribing");
    onError("");
    try {
      const ext = blob.type.includes("mp4") ? ".m4a" : ".webm";
      let data: { text: string; folder?: string };
      if (local === false) {
        // The hosted Studio hands the recording to the helper on this Mac, which keeps it in the meetings folder.
        data = await transcribeOnMac(() => startFileJob(blob, { name: `meeting${ext}`, language, saveAs: title.trim() }));
      } else {
        const form = new FormData();
        form.append("file", blob, `meeting${ext}`);
        form.append("title", title.trim());
        form.append("language", language);
        const res = await fetch("/api/meetings", { method: "POST", body: form });
        data = await res.json();
        if (!res.ok) throw new Error((data as any).error || "Transcription failed");
      }
      setFolder(data.folder || "");
      onTranscript(data.text);
      loadSaved();
      if (current.current) removeRecording(current.current.id).catch(() => {});
      setPhase("recorded");
    } catch (err: any) {
      onError(err.message);
      setPhase("recorded");
    }
  }

  async function openSaved(id: string) {
    onError("");
    try {
      const res = await fetch(`/api/meetings?id=${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Couldn’t open that meeting");
      onTranscript(data.text);
    } catch (err: any) {
      onError(err.message);
    }
  }

  async function openOnMac(id: string) {
    onError("");
    try {
      onTranscript((await getTranscript(id)).text);
    } catch (err: any) {
      onError(err.message);
    }
  }

  const [busyId, setBusyId] = useState("");
  async function transcribeSaved(id: string) {
    setBusyId(id);
    onError("");
    try {
      const res = await fetch("/api/meetings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, language }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Transcription failed");
      onTranscript(data.text);
      loadSaved();
    } catch (err: any) {
      onError(err.message);
    } finally {
      setBusyId("");
    }
  }

  function discard() {
    if (!savedAs && !window.confirm("Discard this recording? It hasn’t been saved anywhere else.")) return;
    if (current.current) removeRecording(current.current.id).catch(() => {});
    current.current = null;
    setSavedAs("");
    setBlob(null);
    setPreviewUrl("");
    setSeconds(0);
    setFolder("");
    setPhase("idle");
  }

  async function downloadLeftover(r: StoredRecording) {
    onError("");
    const b = await loadRecording(r.id).catch(() => null);
    if (!b) return onError("That recording couldn’t be read back from the browser.");
    downloadBlob(b, recordingFilename(r.title, r.startedAt, r.mime));
    await markDownloaded(r.id).catch(() => {});
    loadLeftovers();
  }

  async function useLeftover(r: StoredRecording) {
    onError("");
    const b = await loadRecording(r.id).catch(() => null);
    if (!b) return onError("That recording couldn’t be read back from the browser.");
    current.current = { id: r.id, title: r.title, startedAt: r.startedAt, mime: r.mime };
    setTitle(r.title);
    setSeconds(r.seconds);
    setBlob(b);
    setPreviewUrl(URL.createObjectURL(b));
    setSavedAs(r.downloaded ? recordingFilename(r.title, r.startedAt, r.mime) : "");
    setFolder("");
    setPhase("recorded");
    setLeftovers((all) => all.filter((x) => x.id !== r.id));
  }

  async function deleteLeftover(r: StoredRecording) {
    if (!r.downloaded && !window.confirm("Delete this recording? It hasn’t been saved anywhere else.")) return;
    await removeRecording(r.id).catch(() => {});
    loadLeftovers();
  }

  const live = phase === "recording" || phase === "paused";

  return (
    <div className="flex flex-col gap-4">
      {leftovers.length > 0 && !live && (
        <div className="card flex flex-col gap-3 p-5">
          <h3 className="text-sm font-semibold text-gray-100">
            {leftovers.length === 1 ? "A recording is still in this browser" : "Recordings still in this browser"}
          </h3>
          <ul className="flex flex-col divide-y divide-gray-800">
            {leftovers.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <span className="block truncate text-sm text-gray-200">{r.title || "Untitled recording"}</span>
                  <span className="block text-xs text-gray-500">
                    {new Date(r.startedAt).toLocaleString()} · {fmtTime(r.seconds)}
                    {r.downloaded ? " · saved to your computer" : " · not saved anywhere else yet"}
                  </span>
                </span>
                <span className="flex shrink-0 flex-wrap gap-2">
                  <button type="button" onClick={() => downloadLeftover(r)} className="btn-secondary">
                    <Download size={13} /> Download
                  </button>
                  <button type="button" onClick={() => useLeftover(r)} disabled={phase === "transcribing"} className="btn-ghost">
                    Open
                  </button>
                  <button type="button" onClick={() => deleteLeftover(r)} className="btn-ghost">
                    Delete
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card flex flex-col gap-4 p-5">
        {local === false && (
          <p className="text-sm text-gray-400">
            When you press Stop, the recording is saved to your Downloads. Transcribe runs Whisper on your Mac through
            the BAS helper, and keeps a copy in your meetings folder.
          </p>
        )}
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          disabled={live || phase === "transcribing"}
          placeholder="Meeting title (optional), e.g. Blink sync"
          className="input"
          maxLength={80}
        />

        <label className="flex items-center gap-2 text-sm text-gray-400">
          Spoken language
          <select
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
            disabled={phase === "transcribing"}
            className="input w-auto py-1.5"
            aria-label="Spoken language"
          >
            <option value="en">English</option>
            <option value="fr">French</option>
            <option value="sw">Swahili</option>
            <option value="pt">Portuguese</option>
            <option value="ar">Arabic</option>
            <option value="auto">Detect automatically</option>
          </select>
        </label>

        {(phase === "idle" || phase === "recorded") && (
          <label className="flex items-start gap-2.5 text-sm text-gray-400">
            <input type="checkbox" checked={withTab} onChange={(e) => setWithTab(e.target.checked)} className="mt-1 accent-yellow-500" />
            <span>
              Also capture the meeting tab’s audio (Zoom, Meet or Teams in the browser).
              <span className="block text-xs text-gray-600">Chrome or Edge on a computer. You’ll pick the tab and tick “Also share tab audio”. Your mic is mixed in.</span>
            </span>
          </label>
        )}

        <div className="flex flex-wrap items-center gap-3">
          {phase === "idle" || phase === "recorded" ? (
            <button type="button" onClick={start} className="btn-primary">
              <Circle size={14} className="fill-current" /> {phase === "recorded" ? "Record again" : "Start recording"}
            </button>
          ) : null}

          {live && (
            <>
              <button type="button" onClick={stop} className="btn-primary">
                <Square size={14} className="fill-current" /> Stop
              </button>
              <button type="button" onClick={pauseResume} className="btn-secondary">
                {phase === "paused" ? <Play size={14} /> : <Pause size={14} />} {phase === "paused" ? "Resume" : "Pause"}
              </button>
            </>
          )}

          {(live || blob) && (
            <span className="flex items-center gap-2 font-mono text-sm tabular-nums text-gray-300" aria-live="off">
              {phase === "recording" && <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-500" aria-hidden />}
              {phase === "paused" && <span className="text-xs text-gray-500">Paused</span>}
              {fmtTime(seconds)}
            </span>
          )}
        </div>

        {!blob && phase === "transcribing" && (
          <p className="flex items-center gap-2 border-t border-gray-800 pt-4 text-sm text-gray-500" role="status">
            <Loader2 size={14} className="shrink-0 animate-spin" />
            {macProgress || "Checking on your recording’s transcription…"}
          </p>
        )}

        {blob && phase !== "recording" && phase !== "paused" && (
          <div className="flex flex-col gap-3 border-t border-gray-800 pt-4">
            {previewUrl && <audio src={previewUrl} controls className="w-full" />}
            {savedAs && (
              <p className="flex items-center gap-1.5 break-all text-sm text-gray-400">
                <Download size={14} className="shrink-0" /> Saved to your Downloads as {savedAs}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={transcribe} disabled={phase === "transcribing"} className="btn-primary">
                {phase === "transcribing" ? <Loader2 size={15} className="animate-spin" /> : null}
                {phase === "transcribing" ? "Transcribing…" : "Transcribe"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const c = current.current;
                  const name = c ? recordingFilename(c.title, c.startedAt, c.mime) : "recording.webm";
                  downloadBlob(blob, name);
                  setSavedAs(name);
                  if (c) markDownloaded(c.id).catch(() => {});
                }}
                disabled={phase === "transcribing"}
                className="btn-secondary"
              >
                <Download size={14} /> {savedAs ? "Download again" : "Download"}
              </button>
              <button type="button" onClick={discard} disabled={phase === "transcribing"} className="btn-ghost">
                Discard
              </button>
            </div>
            {phase === "transcribing" && (
              <p className="text-sm text-gray-500">
                {macProgress || "Whisper is running on this computer. Nothing leaves it. Long meetings can take a few minutes."}
              </p>
            )}
            {folder && (
              <p className="flex items-center gap-1.5 break-all text-xs text-gray-500">
                <FolderOpen size={13} className="shrink-0" /> Saved in {folder}
              </p>
            )}
          </div>
        )}
      </div>

      {local === false && macSaved.length > 0 && (
        <div className="card p-5">
          <MacTranscripts items={macSaved} onUse={openOnMac} action="Open transcript" />
        </div>
      )}

      {saved.length > 0 && local !== false && (
        <div className="card p-5">
          <h3 className="mb-2 text-sm font-semibold text-gray-100">Saved meetings</h3>
          <ul className="flex flex-col divide-y divide-gray-800">
            {saved.slice(0, 12).map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <span className="block truncate text-sm text-gray-200">{m.title}</span>
                  <span className="block text-xs text-gray-600">{m.createdAt ? new Date(m.createdAt).toLocaleString() : ""}</span>
                </span>
                {m.hasTranscript ? (
                  <button type="button" onClick={() => openSaved(m.id)} className="btn-ghost shrink-0">
                    Open transcript
                  </button>
                ) : (
                  <button type="button" disabled={busyId === m.id} onClick={() => transcribeSaved(m.id)} className="btn-secondary shrink-0">
                    {busyId === m.id ? <Loader2 size={13} className="animate-spin" /> : null}
                    {busyId === m.id ? "Transcribing…" : "Transcribe"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

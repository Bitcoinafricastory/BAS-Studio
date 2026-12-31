#!/usr/bin/env node
// BAS Studio helper: lets the online Studio (studio.bitcoinafricastory.com) transcribe on this Mac.
//
// The online Studio runs on Vercel, which has no Whisper, refuses uploads over 4.5 MB and is
// often blocked by YouTube. This small server runs on the Mac instead. Chrome sends the audio
// (or a YouTube / X Space link) straight to it, Whisper runs here, and the text goes back to
// the page. Nothing is sent anywhere else.
//
// Each transcription is a job that keeps running if the page is refreshed or closed. The page
// asks for its progress, and picks it back up after a refresh. Finished transcripts are also
// written to ~/bas-studio-transcripts (recordings to ~/bas-studio-meetings), so none is lost.
//
// It listens on 127.0.0.1 only, so other computers can't reach it, and it answers only pages
// from the BAS Studio site (or Studio running on this Mac). No packages needed: plain Node.
//
// Needs whisper, ffmpeg and yt-dlp on the PATH. Settings (optional, as environment variables):
//   BAS_HELPER_PORT     default 47321
//   WHISPER_BIN         default "whisper"
//   WHISPER_MODEL       default "base" (the same as Studio)
//   MEETINGS_DIR        where recordings are kept, default ~/bas-studio-meetings
//   TRANSCRIPTS_DIR     where other transcripts are kept, default ~/bas-studio-transcripts
// Install it to start at login with helper/install.sh.

import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

const execFile = promisify(execFileCb);

const VERSION = 4;
const PORT = Number(process.env.BAS_HELPER_PORT) || 47321;
const WHISPER = process.env.WHISPER_BIN || "whisper";
const MODEL = process.env.WHISPER_MODEL || "base";
const MEETINGS_DIR = process.env.MEETINGS_DIR || path.join(os.homedir(), "bas-studio-meetings");
const TRANSCRIPTS_DIR = process.env.TRANSCRIPTS_DIR || path.join(os.homedir(), "bas-studio-transcripts");
const MAX_UPLOAD = 2 * 1024 ** 3; // 2 GB
const KEEP_JOBS = 30;

// Pages allowed to use the helper: the live Studio, its Vercel previews, and Studio on this Mac.
const ALLOWED_ORIGINS = [
  /^https:\/\/studio\.bitcoinafricastory\.com$/,
  /^https:\/\/bas-studio\.vercel\.app$/,
  /^https:\/\/bas-studio-[a-z0-9-]+-bitcoinafricastorys-projects\.vercel\.app$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];
const originAllowed = (o) => Boolean(o) && ALLOWED_ORIGINS.some((re) => re.test(o));
// Blocks "DNS rebinding", where another site points its own name at this Mac.
const hostAllowed = (h) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h || "");

const log = (...a) => console.log(new Date().toISOString(), ...a);
const lastLine = (s) => String(s || "").split("\n").map((l) => l.trim()).filter(Boolean).pop() || "";

// ---------- Jobs ----------

/** @type {Map<string, any>} newest last */
const jobs = new Map();

function newJob(fields) {
  const job = {
    id: randomUUID(),
    status: "waiting", // waiting | downloading | transcribing | done | error | cancelled
    percent: null, // 0-100 for the current stage, when known
    doneSec: null, // how far Whisper has got, in seconds of audio
    totalSec: null, // the audio's length
    text: "",
    error: "",
    savedTo: "",
    startedAt: new Date().toISOString(),
    finishedAt: "",
    ...fields,
  };
  jobs.set(job.id, job);
  while (jobs.size > KEEP_JOBS) jobs.delete(jobs.keys().next().value);
  return job;
}

const publicJob = (j, withText = true) => {
  const { proc, cancel, ...rest } = j;
  return withText ? rest : { ...rest, text: undefined, words: j.text ? j.text.split(/\s+/).length : 0 };
};

class Cancelled extends Error {}

// One Whisper run at a time: two at once would only slow both down.
let queue = Promise.resolve();
const oneAtATime = (job) => {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
};

/** Runs a program, calling onLine for each output line. Cancelling the job kills it. */
function run(job, bin, args, onLine) {
  return new Promise((resolve, reject) => {
    if (job.status === "cancelled") return reject(new Cancelled());
    const child = spawn(bin, args, { env: { ...process.env, PYTHONUNBUFFERED: "1" } });
    job.proc = child;
    let tail = "";
    const feed = (chunk) => {
      const s = chunk.toString();
      tail = (tail + s).slice(-4000);
      for (const line of s.split(/[\r\n]+/)) if (line.trim()) onLine?.(line);
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      job.proc = null;
      if (job.status === "cancelled") return reject(new Cancelled());
      if (code === 0) resolve();
      else reject(Object.assign(new Error(lastLine(tail) || `exited with ${code}`), { tail }));
    });
  });
}

async function durationOf(file) {
  try {
    const { stdout } = await execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
    const d = parseFloat(stdout);
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

// Whisper's verbose output: "[01:02:03.400 --> 01:02:07.900]  text". The end time is how far it has got.
const STAMP = /-->\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\]/;

async function whisper(job, file, language) {
  if (job.status === "cancelled") throw new Cancelled();
  job.status = "transcribing";
  job.percent = 0;
  job.totalSec = await durationOf(file);
  const dir = path.dirname(file);
  const base = path.basename(file, path.extname(file));
  const args = [file, "--model", MODEL, "--output_format", "txt", "--output_dir", dir, "--fp16", "False", "--verbose", "True"];
  const lang = String(language || "en").toLowerCase();
  if (/^[a-z]{2,3}$/.test(lang)) args.push("--language", lang); // "auto" lets Whisper guess
  try {
    await run(job, WHISPER, args, (line) => {
      const m = STAMP.exec(line);
      if (!m) return;
      job.doneSec = (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]);
      if (job.totalSec) job.percent = Math.min(99, Math.round((job.doneSec / job.totalSec) * 100));
    });
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    if (err.code === "ENOENT") throw new Error("Whisper isn’t installed on this Mac (pip install -U openai-whisper).");
    throw new Error(`Whisper stopped before finishing. ${err.message}`.trim());
  }
  job.percent = 100;
  return (await readFile(path.join(dir, `${base}.txt`), "utf8")).trim();
}

async function download(job, url, dir) {
  if (job.status === "cancelled") throw new Cancelled();
  job.status = "downloading";
  job.percent = 0;
  const out = path.join(dir, "audio.%(ext)s");
  try {
    // An argument list, never a shell, and "--" so a link can't be read as an option.
    await run(job, "yt-dlp", ["-x", "--audio-format", "mp3", "--no-playlist", "--newline", "-o", out, "--", url], (line) => {
      const m = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
      if (m) job.percent = Math.min(99, Math.round(Number(m[1])));
    });
  } catch (err) {
    if (err instanceof Cancelled) throw err;
    if (err.code === "ENOENT") throw new Error("yt-dlp isn’t installed on this Mac (brew install yt-dlp).");
    throw new Error(`Couldn’t download the audio. ${err.message}`.trim());
  }
  const file = (await readdir(dir)).find((f) => f.startsWith("audio.") && !f.endsWith(".part"));
  if (!file) throw new Error("Couldn’t download the audio.");
  return path.join(dir, file);
}

const pad = (n) => String(n).padStart(2, "0");
const stamp = (d = new Date()) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const slugOf = (s, sep = "_", upper = true) => {
  const out = String(s || "")
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_-]+/g, sep)
    .slice(0, 60);
  return upper ? out.toUpperCase() : out.toLowerCase();
};
const meetingId = (title) => (slugOf(title) ? `meeting-${stamp()}_${slugOf(title)}` : `meeting-${stamp()}`);

// Saved transcripts start with a few "# " lines (title, kind, source), then a blank line, then the text.
async function keepTranscript(job, text) {
  await mkdir(TRANSCRIPTS_DIR, { recursive: true });
  const file = path.join(TRANSCRIPTS_DIR, `${stamp()}-${slugOf(job.label, "-", false) || "transcript"}.txt`);
  const head = [`# title: ${job.label}`, `# kind: ${job.kind}`, job.source ? `# source: ${job.source}` : ""].filter(Boolean);
  await writeFile(file, `${head.join("\n")}\n\n${text}\n`);
  return file;
}

function parseTranscript(raw, fallbackTitle) {
  const meta = {};
  let body = raw;
  const m = /^((?:# [a-z]+: .*\n)+)\n/.exec(raw);
  if (m) {
    for (const line of m[1].split("\n")) {
      const kv = /^# ([a-z]+): (.*)$/.exec(line);
      if (kv) meta[kv[1]] = kv[2].trim();
    }
    body = raw.slice(m[0].length);
  } else {
    // Version 2 wrote the title alone on the first line.
    const v2 = /^(https?:\/\/\S+|[^\n]{1,200})\n\n/.exec(raw);
    if (v2 && /^https?:\/\//.test(v2[1])) {
      meta.title = v2[1];
      body = raw.slice(v2[0].length);
    }
  }
  const title = meta.title || fallbackTitle;
  const kind = meta.kind || (/youtu/i.test(title) || /^youtube-/.test(fallbackTitle) ? "youtube" : /x\.com\/i\/spaces/.test(title) ? "xspace" : "file");
  return { title, kind, source: meta.source || "", text: body.trim() };
}

const FILE_ID = /^[\w.-]{1,200}\.txt$/;
const MEETING_ID = /^meeting-\d{8}-\d{6}(?:_[A-Z0-9_]{1,60})?$/;
// Meeting folders keep the title in capitals ("MEETING_WITH_MONRAJ"), so give it back readable case.
const SMALL_WORDS = new Set(["a", "an", "and", "at", "by", "for", "in", "of", "on", "or", "the", "to", "with"]);
const meetingTitle = (id) => {
  const m = /^meeting-\d{8}-\d{6}_?(.*)$/.exec(id);
  if (!m || !m[1]) return "Untitled recording";
  return m[1]
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
};
// When it was made, from the "20261203-152000" in its name (local time); otherwise the file's date.
const stampedAt = (name, fallback) => {
  const m = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  if (!m) return fallback.toISOString();
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
};
const wordsIn = (t) => (t.trim() ? t.trim().split(/\s+/).length : 0);

/** Every transcript saved on this Mac: links and uploads, and recordings. Newest first. */
async function listTranscripts() {
  const out = [];
  for (const name of await readdir(TRANSCRIPTS_DIR).catch(() => [])) {
    if (!FILE_ID.test(name)) continue;
    const file = path.join(TRANSCRIPTS_DIR, name);
    const [raw, info] = await Promise.all([readFile(file, "utf8").catch(() => ""), stat(file).catch(() => null)]);
    if (!raw || !info) continue;
    const t = parseTranscript(raw, name.replace(/\.txt$/, ""));
    out.push({ id: name, title: t.title, kind: t.kind, words: wordsIn(t.text), savedAt: stampedAt(name, info.mtime) });
  }
  for (const dir of await readdir(MEETINGS_DIR).catch(() => [])) {
    if (!MEETING_ID.test(dir)) continue;
    const file = path.join(MEETINGS_DIR, dir, "transcript.txt");
    const [raw, info] = await Promise.all([readFile(file, "utf8").catch(() => ""), stat(file).catch(() => null)]);
    if (!raw || !info) continue;
    out.push({ id: `meeting:${dir}`, title: meetingTitle(dir), kind: "recording", words: wordsIn(raw), savedAt: stampedAt(dir, info.mtime) });
  }
  return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt)).slice(0, 200);
}

async function readTranscript(id) {
  if (id.startsWith("meeting:")) {
    const dir = id.slice("meeting:".length);
    if (!MEETING_ID.test(dir)) return null;
    const raw = await readFile(path.join(MEETINGS_DIR, dir, "transcript.txt"), "utf8").catch(() => null);
    return raw === null ? null : { id, title: meetingTitle(dir), text: raw.trim() };
  }
  if (!FILE_ID.test(id)) return null;
  const raw = await readFile(path.join(TRANSCRIPTS_DIR, id), "utf8").catch(() => null);
  if (raw === null) return null;
  const t = parseTranscript(raw, id.replace(/\.txt$/, ""));
  return { id, title: t.title, text: t.text };
}

/** The video's title, for a readable name in Studio. Falls back to the link. */
async function titleOf(url) {
  try {
    const { stdout } = await execFile("yt-dlp", ["--skip-download", "--no-playlist", "--print", "title", "--", url], { timeout: 45_000 });
    const t = stdout.trim().split("\n")[0];
    return t && t !== "NA" ? t.slice(0, 200) : url;
  } catch {
    return url;
  }
}

async function finish(job, work) {
  try {
    const { text, savedTo } = await work();
    Object.assign(job, { status: "done", text, savedTo, percent: 100, finishedAt: new Date().toISOString() });
    log(`done: ${job.label} (${text.split(/\s+/).length} words)`);
  } catch (err) {
    if (err instanceof Cancelled || job.status === "cancelled") {
      Object.assign(job, { status: "cancelled", finishedAt: new Date().toISOString() });
      log(`cancelled: ${job.label}`);
    } else {
      Object.assign(job, { status: "error", error: err.message || "Something went wrong.", finishedAt: new Date().toISOString() });
      log(`error: ${job.label}: ${job.error}`);
    }
  }
}

// ---------- Starting jobs ----------

const YOUTUBE_RE = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;
const SPACE_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/i\/spaces\/([A-Za-z0-9]{8,32})(?:[/?#].*)?$/;

function startLinkJob(body) {
  let raw = String(body.url || "").trim();
  if (raw && !/^https?:\/\//i.test(raw)) raw = `https://${raw}`; // "youtube.com/…" pasted without https://
  const space = SPACE_RE.exec(raw);
  const url = space ? `https://x.com/i/spaces/${space[1]}` : YOUTUBE_RE.test(raw) ? raw : null;
  if (!url) {
    let host = "";
    try {
      host = new URL(raw).hostname;
    } catch {}
    log(`refused a link to ${host || "something that isn't a web address"}`);
    throw Object.assign(
      new Error(`That link isn’t a YouTube video or an X Space replay${host ? ` (it goes to ${host})` : ""}. X Space links look like https://x.com/i/spaces/…`),
      { status: 400 },
    );
  }

  const job = newJob({ kind: space ? "xspace" : "youtube", label: url, source: url });
  log(`job ${job.id}: ${url}`);
  finish(job, () =>
    oneAtATime(async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "bas-helper-"));
      try {
        job.status = "downloading";
        job.label = await titleOf(url);
        const file = await download(job, url, dir);
        const text = await whisper(job, file, body.language);
        return { text, savedTo: await keepTranscript(job, text) };
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }),
  );
  return job;
}

const safeExt = (name) => {
  const ext = path.extname(String(name || "")).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ".webm";
};

// Receives the file in full (that part needs the page open), then transcribes it as a job.
async function startFileJob(req, q) {
  const size = Number(req.headers["content-length"] || 0);
  if (size > MAX_UPLOAD) throw Object.assign(new Error("That file is over 2 GB."), { status: 413 });

  const keep = q.get("save") === "meeting";
  const dir = keep ? path.join(MEETINGS_DIR, meetingId(q.get("title"))) : await mkdtemp(path.join(os.tmpdir(), "bas-helper-"));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `audio${safeExt(q.get("name"))}`);

  let received = 0;
  req.on("data", (c) => {
    received += c.length;
    if (received > MAX_UPLOAD) req.destroy(new Error("too big"));
  });
  try {
    // The audio is written to disk first, so a failed transcription never loses it.
    await pipeline(req, createWriteStream(file));
  } catch {
    await rm(dir, { recursive: true, force: true }).catch(() => {}); // an upload cut off halfway
    throw Object.assign(new Error("The upload was cut off. Try again."), { status: 400 });
  }

  const label = keep ? q.get("title") || "Recording" : q.get("name") || "Audio file";
  const job = newJob({ kind: keep ? "recording" : "file", label });
  log(`job ${job.id}: ${label} (${(received / 1e6).toFixed(1)} MB)`);
  finish(job, () =>
    oneAtATime(async () => {
      try {
        const text = await whisper(job, file, q.get("language"));
        if (keep) {
          await writeFile(path.join(dir, "transcript.txt"), text + "\n");
          await rm(path.join(dir, "audio.txt"), { force: true });
          return { text, savedTo: dir };
        }
        return { text, savedTo: await keepTranscript(job, text) };
      } catch (err) {
        if (keep && !(err instanceof Cancelled)) err.message += ` The recording is saved in ${dir}.`;
        throw err;
      } finally {
        if (!keep) await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }),
  );
  return job;
}

async function waitFor(job) {
  while (!["done", "error", "cancelled"].includes(job.status)) await new Promise((r) => setTimeout(r, 500));
  if (job.status !== "done") throw Object.assign(new Error(job.error || "Cancelled."), { status: 500 });
  return { text: job.text, method: "whisper", ...(job.kind === "recording" ? { folder: job.savedTo } : {}) };
}

async function health() {
  const has = (bin, args) =>
    execFile(bin, args, { timeout: 20_000 }).then(
      () => true,
      (e) => e.code !== "ENOENT",
    );
  const [whisperOk, ytdlp, ffmpeg] = await Promise.all([has(WHISPER, ["--help"]), has("yt-dlp", ["--version"]), has("ffmpeg", ["-version"])]);
  return { ok: true, app: "bas-studio-helper", version: VERSION, tools: { whisper: whisperOk, ytdlp, ffmpeg } };
}

async function readJson(req) {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 100_000) throw Object.assign(new Error("Request too large"), { status: 413 });
  }
  return JSON.parse(s || "{}");
}

// ---------- Server ----------

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  const send = (status, data) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      ...(originAllowed(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    });
    res.end(JSON.stringify(data));
  };

  if (!hostAllowed(req.headers.host)) return send(403, { error: "Forbidden" });

  // Chrome asks first before a website may talk to this Mac ("private network" preflight).
  if (req.method === "OPTIONS") {
    if (!originAllowed(origin)) return send(403, { error: "Forbidden" });
    res.writeHead(204, {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, DELETE",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    });
    return res.end();
  }

  // Requests from a page must come from BAS Studio. A plain request from this Mac, with no
  // Origin, may only check /health.
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!(req.method === "GET" && url.pathname === "/health" && !origin) && !originAllowed(origin)) {
    return send(403, { error: "This helper only works with BAS Studio." });
  }

  try {
    const p = url.pathname;
    if (req.method === "GET" && p === "/health") return send(200, await health());

    // Jobs: start one, ask how it's going, list recent ones, cancel one.
    if (req.method === "POST" && p === "/jobs/link") return send(200, publicJob(startLinkJob(await readJson(req)), false));
    if (req.method === "POST" && p === "/jobs/file") return send(200, publicJob(await startFileJob(req, url.searchParams), false));
    if (req.method === "GET" && p === "/jobs") return send(200, { jobs: [...jobs.values()].reverse().map((j) => publicJob(j, false)) });
    const m = /^\/jobs\/([0-9a-f-]{36})$/.exec(p);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) return send(404, { error: "That transcription isn’t on this Mac any more. The helper may have restarted." });
      if (req.method === "GET") return send(200, publicJob(job));
      if (req.method === "DELETE") {
        if (["waiting", "downloading", "transcribing"].includes(job.status)) {
          job.status = "cancelled";
          job.proc?.kill("SIGTERM");
        }
        return send(200, publicJob(job, false));
      }
    }

    // Saved transcripts: the list, and one transcript's text.
    if (req.method === "GET" && p === "/transcripts") return send(200, { transcripts: await listTranscripts() });
    if (req.method === "GET" && p === "/transcripts/text") {
      const t = await readTranscript(url.searchParams.get("id") || "");
      return t ? send(200, t) : send(404, { error: "That transcript isn’t on this Mac any more." });
    }

    // Version 1 calls, used by Studio pages opened before the update: start a job and wait.
    if (req.method === "POST" && p === "/transcribe/file") return send(200, await waitFor(await startFileJob(req, url.searchParams)));
    if (req.method === "POST" && p === "/transcribe/link") return send(200, await waitFor(startLinkJob(await readJson(req))));

    return send(404, { error: "Not found" });
  } catch (err) {
    log("error:", err.message);
    return send(err.status || 500, { error: err.message || "Something went wrong." });
  }
});

// Long uploads must not be cut off.
server.requestTimeout = 0;
server.timeout = 0;

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    log(`Port ${PORT} is already in use. Is the helper already running?`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, "127.0.0.1", () => log(`BAS Studio helper ${VERSION} listening on http://127.0.0.1:${PORT}`));

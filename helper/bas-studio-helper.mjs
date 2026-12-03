#!/usr/bin/env node
// BAS Studio helper: lets the online Studio (bas-studio.vercel.app) transcribe on this Mac.
//
// The online Studio runs on Vercel, which has no Whisper, refuses uploads over 4.5 MB and is
// often blocked by YouTube. This small server runs on the Mac instead. Chrome sends the audio
// (or a YouTube / X Space link) straight to it, Whisper runs here, and the text goes back to
// the page. Nothing is sent anywhere else.
//
// It listens on 127.0.0.1 only, so other computers can't reach it, and it answers only pages
// from the BAS Studio site (or Studio running on this Mac). No packages needed: plain Node.
//
// Needs whisper, ffmpeg and yt-dlp on the PATH. Settings (optional, as environment variables):
//   BAS_HELPER_PORT  default 47321
//   WHISPER_BIN      default "whisper"
//   WHISPER_MODEL    default "base" (the same as Studio)
//   MEETINGS_DIR     where recordings are kept, default ~/bas-studio-meetings
// Install it to start at login with helper/install.sh.

import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";

const execFile = promisify(execFileCb);

const VERSION = 1;
const PORT = Number(process.env.BAS_HELPER_PORT) || 47321;
const WHISPER = process.env.WHISPER_BIN || "whisper";
const MODEL = process.env.WHISPER_MODEL || "base";
const MEETINGS_DIR = process.env.MEETINGS_DIR || path.join(os.homedir(), "bas-studio-meetings");
const MAX_UPLOAD = 2 * 1024 ** 3; // 2 GB

// Pages allowed to use the helper: the live Studio, its Vercel previews, and Studio on this Mac.
const ALLOWED_ORIGINS = [
  /^https:\/\/bas-studio\.vercel\.app$/,
  /^https:\/\/bas-studio-[a-z0-9-]+-bitcoinafricastorys-projects\.vercel\.app$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
];
const originAllowed = (o) => Boolean(o) && ALLOWED_ORIGINS.some((re) => re.test(o));
// Blocks "DNS rebinding", where another site points its own name at this Mac.
const hostAllowed = (h) => /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h || "");

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- Whisper and yt-dlp ----------

const has = (bin, args = ["--version"]) =>
  execFile(bin, args, { timeout: 20_000 }).then(
    () => true,
    (e) => e.code !== "ENOENT",
  );

async function whisper(file, language) {
  const dir = path.dirname(file);
  const base = path.basename(file, path.extname(file));
  const args = [file, "--model", MODEL, "--output_format", "txt", "--output_dir", dir, "--fp16", "False"];
  const lang = String(language || "en").toLowerCase();
  if (/^[a-z]{2,3}$/.test(lang)) args.push("--language", lang); // "auto" lets Whisper guess
  try {
    await execFile(WHISPER, args, { maxBuffer: 200 * 1024 * 1024 });
  } catch (err) {
    if (err.code === "ENOENT") throw new Error("Whisper isn’t installed on this Mac (pip install -U openai-whisper).");
    const last = String(err.stderr || err.message).split("\n").map((l) => l.trim()).filter(Boolean).pop();
    throw new Error(`Whisper stopped before finishing. ${last || ""}`.trim());
  }
  const txt = path.join(dir, `${base}.txt`);
  const text = (await readFile(txt, "utf8")).trim();
  return { text, txt };
}

async function download(url, dir) {
  const out = path.join(dir, "audio.%(ext)s");
  try {
    // An argument list, never a shell, and "--" so a link can't be read as an option.
    await execFile("yt-dlp", ["-x", "--audio-format", "mp3", "--no-playlist", "-o", out, "--", url], {
      maxBuffer: 50 * 1024 * 1024,
    });
  } catch (err) {
    if (err.code === "ENOENT") throw new Error("yt-dlp isn’t installed on this Mac (brew install yt-dlp).");
    const last = String(err.stderr || err.message).split("\n").map((l) => l.trim()).filter(Boolean).pop();
    throw new Error(`Couldn’t download the audio. ${last || ""}`.trim());
  }
  const file = (await readdir(dir)).find((f) => f.startsWith("audio."));
  if (!file) throw new Error("Couldn’t download the audio.");
  return path.join(dir, file);
}

// One transcription at a time: two Whisper runs at once would only slow both down.
let queue = Promise.resolve();
const oneAtATime = (job) => {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
};

// ---------- Meetings folder (the same layout Studio uses) ----------

const pad = (n) => String(n).padStart(2, "0");
function meetingId(title, now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = String(title || "")
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s-]+/g, "_")
    .toUpperCase()
    .slice(0, 60);
  return slug ? `meeting-${stamp}_${slug}` : `meeting-${stamp}`;
}

const safeExt = (name) => {
  const ext = path.extname(String(name || "")).toLowerCase();
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ".webm";
};

// ---------- Routes ----------

const YOUTUBE_RE = /^https:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i;
const SPACE_RE = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/i\/spaces\/([A-Za-z0-9]{8,32})(?:[/?#].*)?$/;

async function health() {
  const [whisperOk, ytdlp, ffmpeg] = await Promise.all([has(WHISPER, ["--help"]), has("yt-dlp"), has("ffmpeg", ["-version"])]);
  return { ok: true, app: "bas-studio-helper", version: VERSION, tools: { whisper: whisperOk, ytdlp, ffmpeg } };
}

// POST /transcribe/file?name=…&language=…&save=meeting&title=…   body: the audio or video file
async function transcribeUpload(req, q) {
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
  // The recording is written to disk first, so a failed transcription never loses it.
  try {
    await pipeline(req, createWriteStream(file));
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => {}); // an upload cut off halfway
    throw Object.assign(new Error("The upload was cut off. Try again."), { status: 400 });
  }
  log(`received ${(received / 1e6).toFixed(1)} MB${keep ? ` into ${dir}` : ""}`);

  try {
    const { text, txt } = await oneAtATime(() => whisper(file, q.get("language")));
    if (keep) {
      await writeFile(path.join(dir, "transcript.txt"), text + "\n");
      await rm(txt, { force: true });
      return { text, method: "whisper", folder: dir };
    }
    return { text, method: "whisper" };
  } catch (err) {
    if (keep) err.message += ` The recording was saved in ${dir}.`;
    throw err;
  } finally {
    if (!keep) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// POST /transcribe/link   {"url": "…", "language": "en"}   a YouTube video or an X Space replay
async function transcribeLink(body) {
  const raw = String(body.url || "").trim();
  const space = SPACE_RE.exec(raw);
  const url = space ? `https://x.com/i/spaces/${space[1]}` : YOUTUBE_RE.test(raw) ? raw : null;
  if (!url) throw Object.assign(new Error("Only YouTube and X Space links work here."), { status: 400 });

  const dir = await mkdtemp(path.join(os.tmpdir(), "bas-helper-"));
  try {
    return await oneAtATime(async () => {
      log(`downloading ${url}`);
      const file = await download(url, dir);
      const { text } = await whisper(file, body.language);
      return { text, method: "whisper" };
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readJson(req) {
  let s = "";
  for await (const c of req) {
    s += c;
    if (s.length > 100_000) throw Object.assign(new Error("Request too large"), { status: 413 });
  }
  return JSON.parse(s || "{}");
}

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
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    });
    return res.end();
  }

  // Requests from a page must come from BAS Studio. (A plain request from this Mac, with no
  // Origin, may check /health only.)
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!(req.method === "GET" && url.pathname === "/health" && !origin) && !originAllowed(origin)) {
    return send(403, { error: "This helper only works with BAS Studio." });
  }

  try {
    if (req.method === "GET" && url.pathname === "/health") return send(200, await health());
    if (req.method === "POST" && url.pathname === "/transcribe/file") return send(200, await transcribeUpload(req, url.searchParams));
    if (req.method === "POST" && url.pathname === "/transcribe/link") return send(200, await transcribeLink(await readJson(req)));
    return send(404, { error: "Not found" });
  } catch (err) {
    log("error:", err.message);
    return send(err.status || 500, { error: err.message || "Something went wrong." });
  }
});

// Long uploads and hour-long Whisper runs must not be cut off.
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

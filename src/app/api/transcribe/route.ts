import { NextRequest, NextResponse } from "next/server";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { transcribeFile } from "@/lib/transcribe";
import { getYoutubeTranscript } from "@/lib/youtube";
import { getSpaceTranscript } from "@/lib/xspace";
import { requireAuth } from "@/lib/auth";
import { isHosted } from "@/lib/hosted";
import { assertLocalTools, LocalOnlyError } from "@/lib/local-only";

// Every route here reads request-time secrets (Firebase, Anthropic, xAI) or
// request data — never build-time static content. Without this, Next.js
// attempts to statically pre-render GET routes at build time and fails
// noisily (harmlessly) since those secrets are not available then.
export const dynamic = "force-dynamic";


export const runtime = "nodejs";
export const maxDuration = 300; // local transcription can take a while

// local: false on the hosted Studio, where the page hands Whisper jobs to the helper on the Mac.
export async function GET() {
  const denied = await requireAuth();
  if (denied) return denied;
  return NextResponse.json({ local: !isHosted() });
}

export async function POST(req: NextRequest) {
  const denied = await requireAuth();
  if (denied) return denied;

  const contentType = req.headers.get("content-type") || "";

  try {
    if (contentType.includes("application/json")) {
      const { youtubeUrl, xSpaceUrl } = await req.json();
      if (xSpaceUrl) {
        assertLocalTools("Transcribing an X Space");
        return NextResponse.json(await getSpaceTranscript(String(xSpaceUrl)));
      }
      if (!youtubeUrl) {
        return NextResponse.json({ error: "youtubeUrl or xSpaceUrl is required" }, { status: 400 });
      }
      const result = await getYoutubeTranscript(youtubeUrl);
      return NextResponse.json(result);
    }

    if (contentType.includes("multipart/form-data")) {
      assertLocalTools("Transcribing an audio or video file");
      const formData = await req.formData();
      const file = formData.get("file") as File | null;
      if (!file) {
        return NextResponse.json({ error: "file is required" }, { status: 400 });
      }

      const dir = await mkdtemp(path.join(tmpdir(), "bas-upload-"));
      const rawExt = path.extname(file.name).toLowerCase();
      const ext = /^\.[a-z0-9]{1,5}$/.test(rawExt) ? rawExt : ".mp3";
      const filePath = path.join(dir, `audio${ext}`);
      const buffer = Buffer.from(await file.arrayBuffer());
      await writeFile(filePath, buffer);

      try {
        const text = await transcribeFile(filePath);
        return NextResponse.json({ text, method: "whisper" });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }

    return NextResponse.json({ error: "Unsupported content type" }, { status: 400 });
  } catch (err: any) {
    if (err instanceof LocalOnlyError) {
      return NextResponse.json({ error: err.message, needsMac: true }, { status: 400 });
    }
    console.error("Transcribe error:", err);
    return NextResponse.json({ error: err.message || "Transcription failed" }, { status: 500 });
  }
}

"use client";

import { useState } from "react";
import type { SavedTranscript } from "@/lib/mac-helper";

// Transcripts saved on the Mac, newest first. Three show at a time so the page stays tidy;
// "See more" adds more.

const FIRST = 3;
const STEP = 5;

export default function MacTranscripts({
  items,
  onUse,
  action = "Use this",
}: {
  items: SavedTranscript[];
  onUse: (id: string) => void;
  action?: string;
}) {
  const [shown, setShown] = useState(FIRST);
  if (!items.length) return null;
  const visible = items.slice(0, shown);

  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs text-gray-500">Saved on your Mac</p>
      <ul className="flex flex-col divide-y divide-gray-800 rounded-xl border border-gray-800">
        {visible.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0">
              <span className="block truncate text-sm text-gray-300" title={t.title}>
                {t.title}
              </span>
              <span className="block text-xs text-gray-600">
                {new Date(t.savedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} ·{" "}
                {t.words.toLocaleString()} words
              </span>
            </span>
            <button type="button" onClick={() => onUse(t.id)} className="btn-ghost shrink-0 text-xs">
              {action}
            </button>
          </li>
        ))}
      </ul>
      {items.length > FIRST && (
        <div className="flex items-center gap-3 text-xs">
          {shown < items.length && (
            <button type="button" onClick={() => setShown((n) => n + STEP)} className="text-gray-400 hover:text-gold-fg">
              See more ({items.length - shown})
            </button>
          )}
          {shown > FIRST && (
            <button type="button" onClick={() => setShown(FIRST)} className="text-gray-500 hover:text-gray-300">
              Show less
            </button>
          )}
        </div>
      )}
    </div>
  );
}

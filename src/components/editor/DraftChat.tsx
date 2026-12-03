"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, MessageSquare, Send, Undo2 } from "lucide-react";

// "Talk to the draft": the editor says what she wants changed in her own words, or asks about
// the draft. Changes land in the editor straight away, each with its own Undo.

export interface DraftFields {
  title: string;
  excerpt: string;
  content: string;
}

interface Message {
  role: "user" | "assistant";
  content: string;
  changed?: string[]; // which fields this answer changed
  before?: DraftFields; // the draft just before, for Undo
  undone?: boolean;
  failed?: boolean;
}

const FIELD_NAMES: Record<keyof DraftFields, string> = { title: "headline", excerpt: "excerpt", content: "article" };

export default function DraftChat({
  draft,
  source,
  onChange,
}: {
  draft: DraftFields;
  source?: string;
  onChange: (patch: Partial<DraftFields>) => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (messages.length) endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, busy]);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    const next: Message[] = [...messages, { role: "user", content: text }];
    setMessages(next);
    setInput("");
    setBusy(true);
    const before = { title: draft.title, excerpt: draft.excerpt, content: draft.content };
    try {
      const res = await fetch("/api/draft/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: next.filter((m) => !m.failed).map((m) => ({ role: m.role, content: m.content })),
          draft: before,
          source,
        }),
      });
      const data = await res.json().catch(() => ({ error: `Something went wrong (error ${res.status}).` }));
      if (!res.ok) throw new Error(data.error || "Something went wrong.");
      const changes: Partial<DraftFields> | null = data.changes;
      if (changes) onChange(changes);
      setMessages((m) => [
        ...m,
        {
          role: "assistant",
          content: data.reply,
          changed: changes ? (Object.keys(changes) as (keyof DraftFields)[]).map((k) => FIELD_NAMES[k]) : undefined,
          before: changes ? before : undefined,
        },
      ]);
    } catch (err: any) {
      setMessages((m) => [...m, { role: "assistant", content: err.message, failed: true }]);
    } finally {
      setBusy(false);
    }
  }

  function undo(i: number) {
    const m = messages[i];
    if (!m.before) return;
    onChange(m.before);
    setMessages((all) => all.map((x, idx) => (idx === i ? { ...x, undone: true } : x)));
  }

  return (
    <div className="card flex flex-col gap-3 p-4">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-200">
        <MessageSquare size={14} /> Talk to the draft
      </h3>

      {messages.length === 0 ? (
        <p className="text-xs leading-relaxed text-gray-500">
          Say what you want changed, in your own words, or ask about the draft. For example: “I’m the editor and this was my
          interview, so write it as me: ‘I asked’, not ‘the editor asked’.”
        </p>
      ) : (
        <div className="flex max-h-80 flex-col gap-2.5 overflow-y-auto">
          {messages.map((m, i) => (
            <div
              key={i}
              className={`rounded-xl px-3 py-2 text-sm whitespace-pre-wrap ${
                m.role === "user"
                  ? "ml-6 self-end bg-bas-gold text-on-gold"
                  : m.failed
                    ? "mr-6 border border-red-500/30 text-red-400"
                    : "mr-6 border border-gray-800 bg-gray-900/50 text-gray-100"
              }`}
            >
              {m.content}
              {m.changed && (
                <span className="mt-1.5 flex items-center justify-between gap-2 text-xs text-gray-500">
                  <span>{m.undone ? "Undone" : `Changed the ${m.changed.join(", ")}`}</span>
                  {!m.undone && (
                    <button type="button" onClick={() => undo(i)} className="flex items-center gap-1 text-gray-400 hover:text-gold-fg">
                      <Undo2 size={12} /> Undo
                    </button>
                  )}
                </span>
              )}
            </div>
          ))}
          {busy && (
            <p className="flex items-center gap-2 text-xs text-gray-500">
              <Loader2 size={12} className="animate-spin" /> Working on it…
            </p>
          )}
          <div ref={endRef} />
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
        className="flex items-end gap-2"
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          rows={2}
          placeholder="What should change?"
          aria-label="Tell the draft what to change"
          className="input flex-1 resize-none text-sm"
        />
        <button type="submit" disabled={busy || !input.trim()} className="btn-primary shrink-0 px-3" aria-label="Send">
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
        </button>
      </form>
    </div>
  );
}

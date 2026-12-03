"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Loader2, Send, Undo2, X } from "lucide-react";
import type { DraftFields } from "./DraftChat";

// Highlight text in the editor, press "Change this", and say what you want in your own words.
// The answer shows here first, with the new wording; nothing changes until you press Replace.

interface Message {
  role: "user" | "assistant";
  content: string;
  passage?: string | null; // the proposed new wording
  state?: "replaced" | "undone";
  failed?: boolean;
}

export default function PassageChat({
  quill,
  range,
  draft,
  source,
  top,
  onContentChange,
  onClose,
}: {
  quill: any;
  range: { index: number; length: number };
  draft: DraftFields;
  source?: string;
  top: number;
  onContentChange: (html: string) => void;
  onClose: () => void;
}) {
  // Where the passage is now: it moves as its wording is replaced.
  const [at, setAt] = useState(range);
  const [original] = useState(() => quill.getText(range.index, range.length));
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "nearest" });
  }, [messages, busy]);

  const current = () => quill.getText(at.index, at.length);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    const next: Message[] = [...messages, { role: "user", content: text }];
    setMessages(next);
    setInput("");
    setBusy(true);
    try {
      const res = await fetch("/api/draft/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: next
            .filter((m) => !m.failed)
            .map((m) => ({ role: m.role, content: m.passage ? `${m.content}\n\nProposed wording:\n${m.passage}` : m.content })),
          draft,
          source,
          selection: current(),
        }),
      });
      const data = await res.json().catch(() => ({ error: `Something went wrong (error ${res.status}).` }));
      if (!res.ok) throw new Error(data.error || "Something went wrong.");
      setMessages((m) => [...m, { role: "assistant", content: data.reply, passage: data.passage }]);
    } catch (err: any) {
      setMessages((m) => [...m, { role: "assistant", content: err.message, failed: true }]);
    } finally {
      setBusy(false);
    }
  }

  function put(text: string) {
    quill.deleteText(at.index, at.length, "user");
    quill.insertText(at.index, text, "user");
    setAt({ index: at.index, length: text.length });
    onContentChange(quill.root.innerHTML);
  }

  function replace(i: number) {
    const p = messages[i].passage;
    if (!p) return;
    put(p);
    setMessages((all) => all.map((m, idx) => (idx === i ? { ...m, state: "replaced" } : m.state === "replaced" ? { ...m, state: undefined } : m)));
  }

  function undo(i: number) {
    put(original);
    setMessages((all) => all.map((m, idx) => (idx === i ? { ...m, state: "undone" } : m)));
  }

  return (
    <div
      className="absolute left-0 right-0 z-30 mx-auto flex max-w-md flex-col gap-2.5 rounded-xl border border-gray-700 bg-gray-950 p-3 shadow-xl sm:left-4 sm:right-auto sm:w-[26rem]"
      style={{ top }}
      role="dialog"
      aria-label="Change the highlighted text"
    >
      <div className="flex items-start justify-between gap-2">
        <p className="line-clamp-3 border-l-2 border-bas-gold pl-2 text-xs italic leading-relaxed text-gray-400">{current()}</p>
        <button type="button" onClick={onClose} aria-label="Close" className="shrink-0 text-gray-500 hover:text-gray-200">
          <X size={14} />
        </button>
      </div>

      {messages.length > 0 && (
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          {messages.map((m, i) =>
            m.role === "user" ? (
              <p key={i} className="ml-8 self-end rounded-xl bg-bas-gold px-3 py-1.5 text-sm text-on-gold">
                {m.content}
              </p>
            ) : (
              <div key={i} className={`mr-4 flex flex-col gap-2 text-sm ${m.failed ? "text-red-400" : "text-gray-200"}`}>
                <p className="whitespace-pre-wrap">{m.content}</p>
                {m.passage && (
                  <div className="flex flex-col gap-2 rounded-lg border border-gray-700 bg-gray-900/50 p-2.5">
                    <p className="whitespace-pre-wrap text-sm text-gray-100">{m.passage}</p>
                    <div className="flex items-center gap-2">
                      {m.state === "replaced" ? (
                        <>
                          <span className="flex items-center gap-1 text-xs text-gray-500">
                            <Check size={12} /> Replaced in the article
                          </span>
                          <button type="button" onClick={() => undo(i)} className="flex items-center gap-1 text-xs text-gray-400 hover:text-gold-fg">
                            <Undo2 size={12} /> Undo
                          </button>
                        </>
                      ) : (
                        <button type="button" onClick={() => replace(i)} className="btn-primary px-3 py-1 text-xs">
                          {m.state === "undone" ? "Replace again" : "Replace"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ),
          )}
          {busy && (
            <p className="flex items-center gap-2 text-xs text-gray-500">
              <Loader2 size={12} className="animate-spin" /> Thinking…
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
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
            if (e.key === "Escape") onClose();
          }}
          rows={2}
          placeholder={messages.length ? "Reply, or ask for another change" : "What should change here? Or ask about it."}
          aria-label="Say what should change in the highlighted text"
          className="input flex-1 resize-none text-sm"
        />
        <button type="submit" disabled={busy || !input.trim()} className="btn-primary shrink-0 px-3" aria-label="Send">
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
        </button>
      </form>
    </div>
  );
}

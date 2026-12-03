import { NextRequest, NextResponse } from "next/server";
import { getAnthropic, DEFAULT_MODEL } from "@/lib/anthropic";
import { ACCURACY_RULES, BAS_IDENTITY, DESLOP_RULES, VOICE_RULES } from "@/lib/voice/rules";
import { htmlToText, lintWording } from "@/lib/voice";
import { requireAuth } from "@/lib/auth";

// "Talk to the draft" in the editor. The editor says what she wants in her own words ("I am the
// editor and it was an interview, so write it as me"), or asks a question. The model either just
// answers, or answers and hands back the changed fields. It changes only what she asked for.

export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

const SCHEMA = {
  type: "object",
  properties: {
    reply: {
      type: "string",
      description:
        "What you say back to the editor, in one to three plain sentences. If you changed the draft, say what you changed. If her request is unclear, ask one short question and change nothing.",
    },
    title: { type: "string", description: "The new headline. Only if you changed it." },
    excerpt: { type: "string", description: "The new excerpt. Only if you changed it." },
    passage: {
      type: "string",
      description:
        "Only when she highlighted a passage and asked you to change it: the new version of that passage alone, as plain text with no HTML.",
    },
    content: {
      type: "string",
      description:
        "The whole new article body as HTML, with every part you did not need to change kept exactly as it was. Only if you changed the body.",
    },
  },
  required: ["reply"],
};

function systemPrompt(): string {
  return `${BAS_IDENTITY}

You are working with the BAS editor on one article draft, in a chat beside the draft. She tells you in her own words what she wants, or asks you something about the draft.

How to work:
- Do what she asks, nothing more. She may want something other than "better": a change of point of view, a different angle, a section cut, a fact corrected, a quote put back. Follow her lead. Do not polish or rewrite parts she did not mention.
- Keep every other word, heading, link and paragraph exactly as it is. She may have edited the draft by hand; never undo her edits.
- If she is only asking a question or thinking aloud, answer and change nothing.
- If her request is unclear, ask one short question and change nothing.
- Use only facts in the draft, the source material and what she tells you. Never invent quotes, numbers, names or dates. Quotes must match the source word for word.
- When she gives you a fact about herself or the story (for example that she is the editor, or that it was an interview she ran), use it.
- The body is HTML from the editor: use only <p>, <h2>, <h3>, <strong>, <em>, <a href>, <ul>, <ol>, <li> and <blockquote>.
- Every change must follow the BAS style below.

${VOICE_RULES}

${DESLOP_RULES}

${ACCURACY_RULES}

Always answer through the respond tool. Fill title, excerpt or content only when you changed that field.`;
}

export async function POST(req: NextRequest) {
  const denied = await requireAuth();
  if (denied) return denied;

  try {
    const { messages, draft, source, selection } = (await req.json()) as {
      messages: ChatTurn[];
      draft: { title: string; excerpt: string; content: string };
      source?: string;
      selection?: string; // the passage she highlighted, when the chat is about that passage
    };
    const turns = (Array.isArray(messages) ? messages : [])
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-20);
    if (!turns.length || turns[turns.length - 1].role !== "user") {
      return NextResponse.json({ error: "Say what you’d like to change or ask." }, { status: 400 });
    }
    if (!draft || typeof draft.content !== "string") {
      return NextResponse.json({ error: "No draft was sent." }, { status: 400 });
    }

    // The draft as it is right now goes with the latest message, so the model always works on
    // her current version, including anything she changed by hand since the last message.
    const current = `The draft as it is now:

<title>${draft.title || ""}</title>
<excerpt>${draft.excerpt || ""}</excerpt>
<body>
${draft.content}
</body>${
      source?.trim()
        ? `

The source material the draft was written from (transcript or notes; for facts and exact quotes only):
<source>
${source.slice(0, 120_000)}
</source>`
        : ""
    }${
      selection?.trim()
        ? `

She highlighted this passage and is talking about it:
<highlighted>
${selection.trim()}
</highlighted>
If she asks for a change, put the new version of the highlighted passage alone in passage (plain text, no HTML) and leave title, excerpt and content empty. Change nothing outside it.`
        : ""
    }`;

    const history = turns.map((m, i) =>
      i === turns.length - 1 ? { role: m.role, content: `${current}\n\nThe editor says:\n${m.content}` } : m,
    );

    const client = await getAnthropic();
    const ask = async (msgs: { role: "user" | "assistant"; content: string }[]) => {
      const res = await client.messages.create({
        model: DEFAULT_MODEL,
        max_tokens: 16_000,
        temperature: 0.3,
        system: systemPrompt(),
        tools: [{ name: "respond", description: "Answer the editor, with any changed fields.", input_schema: SCHEMA as any }],
        tool_choice: { type: "tool", name: "respond" },
        messages: msgs,
      });
      const block = res.content.find((b: any) => b.type === "tool_use") as any;
      if (!block?.input?.reply) {
        throw new Error(
          res.stop_reason === "max_tokens" ? "The draft was too long to change in one go. Try a smaller request." : "No answer came back. Try again.",
        );
      }
      return block.input as { reply: string; title?: string; excerpt?: string; content?: string; passage?: string };
    };

    let out = await ask(history);

    // One retry if the change itself broke the BAS style where the old version didn't.
    const changedText = [out.title, out.excerpt, out.content ? htmlToText(out.content) : "", out.passage].filter(Boolean).join("\n");
    if (changedText) {
      const before = lintWording([draft.title, draft.excerpt, htmlToText(draft.content)].join("\n")).length;
      const issues = lintWording(changedText);
      if (issues.length > before) {
        out = await ask([
          ...history,
          { role: "assistant", content: JSON.stringify(out) },
          {
            role: "user",
            content: `Your change breaks the BAS style: ${issues.map((i) => i.message).join(" ")} Make the same change again without breaking it.`,
          },
        ]);
      }
    }

    if (selection?.trim()) {
      const passage = out.passage?.trim();
      return NextResponse.json({ reply: out.reply, passage: passage && passage !== selection.trim() ? passage : null, changes: null });
    }

    const changed: { title?: string; excerpt?: string; content?: string } = {};
    if (out.title?.trim() && out.title.trim() !== draft.title) changed.title = out.title.trim();
    if (out.excerpt?.trim() && out.excerpt.trim() !== draft.excerpt) changed.excerpt = out.excerpt.trim();
    if (out.content?.trim() && out.content.trim() !== draft.content.trim()) changed.content = out.content.trim();

    return NextResponse.json({ reply: out.reply, changes: Object.keys(changed).length ? changed : null });
  } catch (err: any) {
    console.error("Draft chat error:", err);
    return NextResponse.json({ error: err.message || "Something went wrong. Try again." }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { readFile } from "fs/promises";
import { join } from "path";

export const dynamic = "force-dynamic";

/**
 * GET /api/chat/history?sessionKey=agent:henry-super:main&limit=50
 *
 * Fetches conversation history by reading the transcript JSONL file directly.
 * Resolves session key → sessionId via sessions.json, then reads the JSONL.
 */

const OPENCLAW_HOME = process.env.OPENCLAW_HOME || join(process.env.HOME || "/root", ".openclaw");

async function resolveTranscriptPath(sessionKey: string): Promise<string | null> {
  try {
    const sessionsPath = join(OPENCLAW_HOME, "sessions.json");
    const raw = await readFile(sessionsPath, "utf-8");
    const sessionsData = JSON.parse(raw);

    const entry = sessionsData.sessions?.[sessionKey] || sessionsData[sessionKey];
    let sessionId: string | null = null;

    if (entry?.sessionId) {
      sessionId = entry.sessionId;
    } else if (entry?.id) {
      sessionId = entry.id;
    }

    if (!sessionId) return null;

    const parts = sessionKey.split(":");
    const agentId = parts.length >= 2 ? parts[1] : "main";

    return join(OPENCLAW_HOME, "agents", agentId, "sessions", `${sessionId}.jsonl`);
  } catch {
    return null;
  }
}

type TranscriptEntry = {
  type: string;
  id: string;
  timestamp: number;
  message: {
    role: string;
    content: string | Array<{ type: string; text?: string; [k: string]: unknown }>;
  };
};

/**
 * Strip OpenClaw envelope metadata from message text.
 * Telegram messages arrive with system event headers, conversation info JSON,
 * sender metadata, media attachment tags, etc. Extract just the human message.
 */
function stripEnvelopeMetadata(text: string): string {
  let cleaned = text;

  // Remove system event lines at the top
  cleaned = cleaned.replace(/^(System:\s*\[.*?\].*\n)+/gm, "");

  // Remove "Conversation info (untrusted metadata):" block with JSON
  cleaned = cleaned.replace(
    /Conversation info \(untrusted metadata\):\s*```json\s*\{[\s\S]*?\}\s*```\s*/g,
    "",
  );

  // Remove "Sender (untrusted metadata):" block with JSON
  cleaned = cleaned.replace(
    /Sender \(untrusted metadata\):\s*```json\s*\{[\s\S]*?\}\s*```\s*/g,
    "",
  );

  // Remove media attachment lines
  cleaned = cleaned.replace(/^\[media attached:.*?\]\s*$/gm, "");
  cleaned = cleaned.replace(/^To send an image back.*$/gm, "");

  // Remove inbound context JSON block
  cleaned = cleaned.replace(
    /## Inbound Context.*?```json\s*\{[\s\S]*?\}\s*```\s*/g,
    "",
  );

  // Clean up excessive whitespace left behind
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();

  return cleaned;
}

function extractText(content: string | Array<{ type: string; text?: string }>): string {
  if (typeof content === "string") return stripEnvelopeMetadata(content);
  if (Array.isArray(content)) {
    return content
      .filter((p) => p.type === "text" && p.text)
      .map((p) => stripEnvelopeMetadata(p.text!))
      .join("\n");
  }
  return "";
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const sessionKey = searchParams.get("sessionKey");
    const limit = parseInt(searchParams.get("limit") || "50", 10);

    if (!sessionKey) {
      return NextResponse.json(
        { error: "sessionKey query param required" },
        { status: 400 },
      );
    }

    const transcriptPath = await resolveTranscriptPath(sessionKey);
    if (!transcriptPath) {
      return NextResponse.json({ sessionKey, messages: [], truncated: false });
    }

    let rawContent: string;
    try {
      rawContent = await readFile(transcriptPath, "utf-8");
    } catch {
      return NextResponse.json({ sessionKey, messages: [], truncated: false });
    }

    const lines = rawContent.trim().split("\n").filter(Boolean);
    const entries: TranscriptEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Skip malformed lines
      }
    }

    // Filter to user/assistant messages with actual text content
    const messages = entries
      .filter((e) => {
        const role = e.message?.role;
        return role === "user" || role === "assistant";
      })
      .map((e) => {
        const text = extractText(e.message.content);
        return {
          id: e.id || `t-${e.timestamp}`,
          role: e.message.role,
          text: text.trim(),
          timestamp: e.timestamp,
        };
      })
      .filter((m) => {
        if (!m.text) return false;
        if (m.text === "HEARTBEAT_OK") return false;
        if (m.text === "NO_REPLY") return false;
        if (m.text.startsWith("Read HEARTBEAT.md")) return false;
        // Filter out pure system event messages (no human content after stripping)
        if (m.role === "user" && /^System:\s*\[/.test(m.text) && !m.text.includes("\n")) return false;
        return true;
      });

    const truncated = messages.length > limit;
    const sliced = messages.slice(-limit);

    return NextResponse.json({
      sessionKey,
      messages: sliced,
      truncated,
    });
  } catch (err) {
    console.error("Chat history GET error:", err);
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

/**
 * Claude session discovery — reads Claude Code's storage to list resumable sessions.
 *
 * Claude stores sessions as JSONL files in ~/.claude/projects/{project-path}/.
 * The global ~/.claude/history.jsonl indexes every user prompt with sessionId,
 * project, timestamp, and display (prompt text). By aggregating history entries
 * per session and enriching with JSONL file metadata we build a session list.
 */

import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import path from "node:path";

export interface ClaudeSessionInfo {
  sessionId: string;
  title: string;
  slug: string | null;
  lastActivity: number;
  gitBranch: string | null;
  messageCount: number;
  sizeBytes: number;
}

/**
 * Convert an absolute project path to Claude's directory name format.
 * /home/jocel/projects/honeybee → -home-jocel-projects-honeybee
 */
function projectPathToDir(projectCwd: string): string {
  return projectCwd.replace(/\//g, "-").replace(/^-/, "-");
}

interface HistoryEntry {
  display: string;
  timestamp: number;
  sessionId: string;
  project: string;
}

interface SessionAgg {
  firstDisplay: string;
  lastTimestamp: number;
  count: number;
}

/**
 * Read history.jsonl and group entries by sessionId for a given project.
 */
async function readHistory(projectCwd: string): Promise<Map<string, SessionAgg>> {
  const historyPath = path.join(homedir(), ".claude", "history.jsonl");
  const sessions = new Map<string, SessionAgg>();

  let stream;
  try {
    stream = createReadStream(historyPath, { encoding: "utf-8" });
  } catch {
    return sessions;
  }

  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Partial<HistoryEntry>;
        if (
          typeof entry.sessionId !== "string" ||
          typeof entry.project !== "string" ||
          typeof entry.timestamp !== "number"
        ) continue;

        if (entry.project !== projectCwd) continue;

        const existing = sessions.get(entry.sessionId);
        if (existing) {
          if (entry.timestamp > existing.lastTimestamp) {
            existing.lastTimestamp = entry.timestamp;
          }
          existing.count++;
        } else {
          sessions.set(entry.sessionId, {
            firstDisplay: typeof entry.display === "string" ? entry.display : "",
            lastTimestamp: entry.timestamp,
            count: 1,
          });
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // Stream error — return what we have
  }

  return sessions;
}

/**
 * Read the first user-type line from a session JSONL file to extract slug and gitBranch.
 */
async function readSessionMeta(
  filePath: string,
): Promise<{ slug: string | null; gitBranch: string | null }> {
  let stream;
  try {
    stream = createReadStream(filePath, { encoding: "utf-8" });
  } catch {
    return { slug: null, gitBranch: null };
  }

  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let linesRead = 0;

  try {
    for await (const line of rl) {
      if (++linesRead > 50) break; // Don't scan too deep
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "user") {
          rl.close();
          return {
            slug: typeof obj.slug === "string" ? obj.slug : null,
            gitBranch: typeof obj.gitBranch === "string" ? obj.gitBranch : null,
          };
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // Stream error
  }

  return { slug: null, gitBranch: null };
}

/**
 * List resumable Claude sessions for a given project directory.
 * Returns sessions sorted by last activity (newest first), capped at 50.
 */
export async function listClaudeSessions(projectCwd: string): Promise<ClaudeSessionInfo[]> {
  const history = await readHistory(projectCwd);
  if (history.size === 0) return [];

  const projectDir = projectPathToDir(projectCwd);
  const sessionsDir = path.join(homedir(), ".claude", "projects", projectDir);

  const results: ClaudeSessionInfo[] = [];

  const entries = Array.from(history.entries());
  // Process in parallel (bounded to avoid too many open FDs)
  const BATCH_SIZE = 20;
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const batch = entries.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async ([sessionId, agg]) => {
        const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);

        let fileSize: number;
        try {
          const s = await stat(filePath);
          fileSize = s.size;
        } catch {
          return null; // Orphaned history entry — file doesn't exist
        }

        const meta = await readSessionMeta(filePath);

        return {
          sessionId,
          title: agg.firstDisplay || meta.slug || sessionId.slice(0, 8),
          slug: meta.slug,
          lastActivity: agg.lastTimestamp,
          gitBranch: meta.gitBranch,
          messageCount: agg.count,
          sizeBytes: fileSize,
        } satisfies ClaudeSessionInfo;
      }),
    );

    for (const r of batchResults) {
      if (r) results.push(r);
    }
  }

  // Sort newest first, cap at 50
  results.sort((a, b) => b.lastActivity - a.lastActivity);
  return results.slice(0, 50);
}

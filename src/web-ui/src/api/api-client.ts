import type { SessionInfo, ResumeSession } from "../types.js";
import { state } from "../state/app-state.js";

function headers(): HeadersInit {
  return {
    Authorization: "Bearer " + state.token,
    "Content-Type": "application/json",
  };
}

/** Fetch the current session list from the server. */
export async function fetchSessions(): Promise<SessionInfo[]> {
  const res = await fetch(location.origin + "/api/sessions", {
    headers: { Authorization: "Bearer " + state.token },
  });
  if (res.status === 401) throw new AuthError("Session expired");
  if (!res.ok) throw new Error("Failed to fetch sessions");
  return res.json();
}

/** Create a new session. */
export async function createSessionApi(id: string, resumeId?: string): Promise<void> {
  const body: Record<string, string> = { id };
  if (resumeId) body.resumeId = resumeId;
  const res = await fetch(location.origin + "/api/sessions", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("Failed to create session");
}

/** Kill (delete) a session. */
export async function killSessionApi(id: string): Promise<void> {
  await fetch(location.origin + "/api/sessions/" + encodeURIComponent(id), {
    method: "DELETE",
    headers: { Authorization: "Bearer " + state.token },
  });
}

/** Submit a password and return a bearer token. */
export async function login(password: string): Promise<string> {
  const res = await fetch(location.origin + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || "Login failed");
  }
  const data = await res.json();
  return data.token;
}

/** Fetch resumable Claude sessions. */
export async function fetchClaudeSessions(): Promise<ResumeSession[]> {
  const res = await fetch(location.origin + "/api/claude-sessions", {
    headers: { Authorization: "Bearer " + state.token },
  });
  if (!res.ok) throw new Error("Failed to fetch Claude sessions");
  return res.json();
}

/** Sentinel error for 401 responses. */
export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

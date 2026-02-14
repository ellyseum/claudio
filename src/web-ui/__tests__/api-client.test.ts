import { describe, it, expect, vi, beforeEach } from "vitest";
import { state } from "../src/state/app-state.js";
import { fetchSessions, createSessionApi, killSessionApi, login, fetchClaudeSessions, AuthError } from "../src/api/api-client.js";

describe("api-client", () => {
  beforeEach(() => {
    state.token = "test-token";
    vi.restoreAllMocks();
  });

  describe("fetchSessions", () => {
    it("returns session list on success", async () => {
      const sessions = [{ id: "s1", exited: false }];
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(sessions), { status: 200 }));
      const result = await fetchSessions();
      expect(result).toEqual(sessions);
    });

    it("throws AuthError on 401", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 401 }));
      await expect(fetchSessions()).rejects.toThrow(AuthError);
    });

    it("throws on non-ok response", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
      await expect(fetchSessions()).rejects.toThrow("Failed to fetch sessions");
    });

    it("sends Authorization header", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("[]", { status: 200 }));
      await fetchSessions();
      const headers = spy.mock.calls[0][1]?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer test-token");
    });
  });

  describe("createSessionApi", () => {
    it("sends POST with session id", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
      await createSessionApi("new-session");
      expect(spy.mock.calls[0][1]?.method).toBe("POST");
      const body = JSON.parse(spy.mock.calls[0][1]?.body as string);
      expect(body.id).toBe("new-session");
    });

    it("includes resumeId when provided", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
      await createSessionApi("new", "resume-id");
      const body = JSON.parse(spy.mock.calls[0][1]?.body as string);
      expect(body.resumeId).toBe("resume-id");
    });

    it("throws on failure", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
      await expect(createSessionApi("test")).rejects.toThrow("Failed to create session");
    });
  });

  describe("killSessionApi", () => {
    it("sends DELETE request", async () => {
      const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
      await killSessionApi("session-1");
      expect(spy.mock.calls[0][1]?.method).toBe("DELETE");
      expect(spy.mock.calls[0][0]).toContain("/api/sessions/session-1");
    });
  });

  describe("login", () => {
    it("returns token on success", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ token: "jwt-token" }), { status: 200 }),
      );
      const token = await login("password123");
      expect(token).toBe("jwt-token");
    });

    it("throws with server error message", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ error: "Invalid password" }), { status: 401 }),
      );
      await expect(login("wrong")).rejects.toThrow("Invalid password");
    });

    it("throws generic message when no error in body", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
      await expect(login("test")).rejects.toThrow("Login failed");
    });
  });

  describe("fetchClaudeSessions", () => {
    it("returns sessions on success", async () => {
      const sessions = [{ sessionId: "abc", title: "Test" }];
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(sessions), { status: 200 }));
      const result = await fetchClaudeSessions();
      expect(result).toEqual(sessions);
    });

    it("throws on failure", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
      await expect(fetchClaudeSessions()).rejects.toThrow("Failed to fetch Claude sessions");
    });
  });

  describe("AuthError", () => {
    it("has correct name", () => {
      const err = new AuthError("test");
      expect(err.name).toBe("AuthError");
      expect(err.message).toBe("test");
      expect(err instanceof Error).toBe(true);
    });
  });
});

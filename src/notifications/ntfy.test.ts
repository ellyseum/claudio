import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NtfyClient } from "./ntfy.js";

describe("NtfyClient", () => {
  const config = { url: "https://ntfy.sh", topic: "test-topic" };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends POST to correct URL with topic", async () => {
    const client = new NtfyClient(config);
    await client.send("Test Title", "Test message");

    expect(fetch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe("https://ntfy.sh/test-topic");
    expect(call[1]?.method).toBe("POST");
  });

  it("sets correct headers (title, priority, content-type)", async () => {
    const client = new NtfyClient(config);
    await client.send("My Title", "body", 5);

    const call = vi.mocked(fetch).mock.calls[0];
    const headers = call[1]?.headers as Record<string, string>;
    expect(headers.Title).toBe("My Title");
    expect(headers.Priority).toBe("5");
    expect(headers["Content-Type"]).toBe("text/plain");
  });

  it("sends message body as plain text", async () => {
    const client = new NtfyClient(config);
    await client.send("Title", "Hello world");

    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[1]?.body).toBe("Hello world");
  });

  it("clamps priority to 1-5 range", async () => {
    const client = new NtfyClient(config);
    await client.send("Title", "body", 99);
    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>).Priority).toBe("5");

    await client.send("Title", "body", -1);
    expect((vi.mocked(fetch).mock.calls[1][1]?.headers as Record<string, string>).Priority).toBe("1");
  });

  it("defaults priority to 3", async () => {
    const client = new NtfyClient(config);
    await client.send("Title", "body");

    const headers = vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.Priority).toBe("3");
  });

  it("does not throw on fetch error (fire-and-forget)", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network error"));
    const client = new NtfyClient(config);
    await expect(client.send("Title", "body")).resolves.toBeUndefined();
  });

  it("does not throw on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    const client = new NtfyClient(config);
    await expect(client.send("Title", "body")).resolves.toBeUndefined();
  });

  it("respects custom URL", async () => {
    const client = new NtfyClient({ url: "https://custom.ntfy.local", topic: "my-topic" });
    await client.send("Title", "body");

    expect(vi.mocked(fetch).mock.calls[0][0]).toBe("https://custom.ntfy.local/my-topic");
  });
});

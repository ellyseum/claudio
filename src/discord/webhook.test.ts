import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WebhookClient } from "./webhook.js";

describe("WebhookClient", () => {
  const validUrl = "https://discord.com/api/webhooks/123456789012345678/abcdef123456";

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects invalid webhook URLs", () => {
    expect(() => new WebhookClient("https://example.com/webhook")).toThrow("Invalid Discord webhook URL");
    expect(() => new WebhookClient("http://discord.com/api/webhooks/123/abc")).toThrow();
    expect(() => new WebhookClient("")).toThrow();
  });

  it("accepts valid Discord webhook URLs", () => {
    expect(() => new WebhookClient(validUrl)).not.toThrow();
  });

  it("sends embeds via POST", async () => {
    const client = new WebhookClient(validUrl);
    const embeds = [{ title: "Test", color: 0xff0000 }];

    await client.send(embeds);

    expect(fetch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe(validUrl);
    expect(call[1]?.method).toBe("POST");
    expect(JSON.parse(call[1]?.body as string)).toEqual({ embeds });
  });

  it("skips send for empty embeds", async () => {
    const client = new WebhookClient(validUrl);
    await client.send([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not throw on fetch error", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network error"));
    const client = new WebhookClient(validUrl);

    // Should not throw
    await expect(client.send([{ title: "test" }])).resolves.toBeUndefined();
  });

  it("does not throw on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 429 } as Response);
    const client = new WebhookClient(validUrl);

    await expect(client.send([{ title: "test" }])).resolves.toBeUndefined();
  });
});

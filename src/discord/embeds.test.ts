import { describe, it, expect } from "vitest";
import {
  sessionStartEmbed,
  toolCallEmbed,
  fileEditEmbed,
  gitCommitEmbed,
  errorEmbed,
  sessionEndEmbed,
  chatReplyEmbed,
  carapaceWarnEmbed,
  carapaceBlockEmbed,
  statusEmbed,
} from "./embeds.js";

describe("embeds", () => {
  it("sessionStartEmbed has green color and fields", () => {
    const embed = sessionStartEmbed("user", "/home/dev/project");
    expect(embed.color).toBe(0x2ecc71);
    expect(embed.title).toBe("Session Started");
    expect(embed.fields).toHaveLength(2);
    expect(embed.fields![0].value).toBe("user");
    expect(embed.fields![1].value).toBe("/home/dev/project");
    expect(embed.timestamp).toBeDefined();
  });

  it("toolCallEmbed has blue color and truncates summary", () => {
    const long = "x".repeat(300);
    const embed = toolCallEmbed("Bash", long);
    expect(embed.color).toBe(0x3498db);
    expect(embed.title).toBe("Tool: Bash");
    expect(embed.description!.length).toBeLessThanOrEqual(200);
    expect(embed.description!.endsWith("\u2026")).toBe(true);
  });

  it("fileEditEmbed shows file count and preview", () => {
    const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const embed = fileEditEmbed(3, files);
    expect(embed.title).toBe("Edited 3 files");
    expect(embed.description).toContain("`src/a.ts`");
    expect(embed.color).toBe(0x3498db);
  });

  it("fileEditEmbed singular for 1 file", () => {
    const embed = fileEditEmbed(1, ["src/a.ts"]);
    expect(embed.title).toBe("Edited 1 file");
  });

  it("fileEditEmbed shows +N more for many files", () => {
    const files = Array.from({ length: 8 }, (_, i) => `src/file${i}.ts`);
    const embed = fileEditEmbed(8, files);
    expect(embed.description).toContain("+3 more");
  });

  it("gitCommitEmbed has purple color", () => {
    const embed = gitCommitEmbed("fix: resolve race condition");
    expect(embed.color).toBe(0x9b59b6);
    expect(embed.description).toBe("fix: resolve race condition");
  });

  it("errorEmbed has red color", () => {
    const embed = errorEmbed("something went wrong");
    expect(embed.color).toBe(0xe74c3c);
    expect(embed.title).toBe("Error");
  });

  it("sessionEndEmbed has gray color", () => {
    const embed = sessionEndEmbed();
    expect(embed.color).toBe(0x95a5a6);
    expect(embed.title).toBe("Session Ended");
  });

  it("chatReplyEmbed truncates long text", () => {
    const long = "x".repeat(2000);
    const embed = chatReplyEmbed(long);
    expect(embed.color).toBe(0xf1c40f);
    expect(embed.description!.length).toBeLessThanOrEqual(1900);
  });

  it("carapaceWarnEmbed has orange color", () => {
    const embed = carapaceWarnEmbed();
    expect(embed.color).toBe(0xe67e22);
    expect(embed.title).toBe("Security Warning");
  });

  it("carapaceBlockEmbed has red color", () => {
    const embed = carapaceBlockEmbed();
    expect(embed.color).toBe(0xe74c3c);
    expect(embed.title).toBe("Message Blocked");
  });

  it("statusEmbed shows model and mode", () => {
    const embed = statusEmbed("opus 4.6", "bypass", "Writing code");
    expect(embed.fields).toHaveLength(3);
    expect(embed.fields![0].value).toBe("opus 4.6");
    expect(embed.fields![1].value).toBe("bypass");
    expect(embed.fields![2].value).toBe("Writing code");
  });

  it("statusEmbed omits activity when null", () => {
    const embed = statusEmbed("sonnet 4.5", "default", null);
    expect(embed.fields).toHaveLength(2);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { state } from "../src/state/app-state.js";

// Mock api-client
vi.mock("../src/api/api-client.js", () => ({
  fetchClaudeSessions: vi.fn(),
  createSessionApi: vi.fn(),
}));

// Mock console-panel
vi.mock("../src/ui/console-panel.js", () => ({
  logConsole: vi.fn(),
}));

import { showResumePicker, closeResumePicker } from "../src/ui/resume-picker.js";
import { fetchClaudeSessions } from "../src/api/api-client.js";

const mockSessions = [
  {
    sessionId: "abc-123",
    title: "Fix auth bug",
    slug: "fix-auth",
    gitBranch: "main",
    lastActivity: Date.now() - 60000,
    messageCount: 12,
    sizeBytes: 1024,
  },
  {
    sessionId: "def-456",
    title: "Add feature",
    slug: "add-feature",
    gitBranch: "feature/new",
    lastActivity: Date.now() - 3600000,
    messageCount: 25,
    sizeBytes: 4096,
  },
];

describe("resume-picker", () => {
  beforeEach(() => {
    state.resumeData = [];
    state.resumeSelectedIdx = -1;
    document.body.innerHTML = "";
    vi.mocked(fetchClaudeSessions).mockResolvedValue(mockSessions as any);
  });

  afterEach(() => {
    closeResumePicker();
    vi.clearAllMocks();
  });

  it("creates overlay and modal on show", async () => {
    await showResumePicker();
    expect(document.getElementById("resume-overlay")).not.toBeNull();
    expect(document.getElementById("resume-modal")).not.toBeNull();
  });

  it("populates session list", async () => {
    await showResumePicker();
    const items = document.querySelectorAll(".resume-item");
    expect(items.length).toBe(2);
  });

  it("selects first item by default", async () => {
    await showResumePicker();
    expect(state.resumeSelectedIdx).toBe(0);
    const first = document.querySelector(".resume-item.selected");
    expect(first).not.toBeNull();
  });

  it("closes when overlay is clicked", async () => {
    await showResumePicker();
    const overlay = document.getElementById("resume-overlay")!;
    overlay.click();
    expect(document.getElementById("resume-overlay")).toBeNull();
  });

  it("toggles off when called twice", async () => {
    await showResumePicker();
    expect(document.getElementById("resume-overlay")).not.toBeNull();
    await showResumePicker(); // second call closes it
    expect(document.getElementById("resume-overlay")).toBeNull();
  });

  it("shows empty message when no sessions", async () => {
    vi.mocked(fetchClaudeSessions).mockResolvedValue([]);
    await showResumePicker();
    const empty = document.getElementById("resume-empty");
    expect(empty).not.toBeNull();
    expect(empty!.textContent).toContain("No resumable sessions");
  });

  it("displays session titles", async () => {
    await showResumePicker();
    const titles = document.querySelectorAll(".resume-item-title");
    expect(titles[0].textContent).toBe("Fix auth bug");
    expect(titles[1].textContent).toBe("Add feature");
  });

  it("filters sessions by search input", async () => {
    await showResumePicker();
    const search = document.getElementById("resume-search") as HTMLInputElement;
    search.value = "auth";
    search.dispatchEvent(new Event("input"));
    const visible = document.querySelectorAll(".resume-item:not(.hidden)");
    expect(visible.length).toBe(1);
  });

  it("closes on Escape key", async () => {
    await showResumePicker();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(document.getElementById("resume-overlay")).toBeNull();
  });

  it("closeResumePicker resets state", async () => {
    await showResumePicker();
    state.resumeData = mockSessions as any;
    state.resumeSelectedIdx = 1;
    closeResumePicker();
    expect(state.resumeData).toEqual([]);
    expect(state.resumeSelectedIdx).toBe(-1);
  });
});

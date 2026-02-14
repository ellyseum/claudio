/**
 * Workspace plugin — FUSE-based copy-on-write workspace for Claude Code.
 *
 * Mounts a FUSE filesystem that overlays a git clone. Claude reads from
 * the clone, writes go to an in-memory overlay. Session ends → apply or discard.
 *
 * Optional ACP claim enforcement prevents multi-agent write conflicts.
 *
 * Activated by --workspace flag. Requires fuse-native + libfuse3-dev.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let overlay: import("../workspace/fuse-overlay.js").FuseOverlay | null = null;
let guard: import("../workspace/acp-guard.js").AcpFileGuard | null = null;
let ctx: PluginContext | null = null;
let cloneDir: string | null = null;
let mountDir: string | null = null;

const plugin: ClaudioPlugin = {
  name: "workspace",
  description: "FUSE Copy-on-Write Workspace",

  // Before PTY spawn — sets CWD for the session
  order: { priority: -80 },

  flags: [
    { name: "--workspace", type: "boolean", description: "Enable FUSE workspace", default: false },
    { name: "--workspace-repo", type: "string", description: "Git repo URL or local path to clone" },
    { name: "--workspace-branch", type: "string", description: "Git branch to clone (default: main)" },
    { name: "--workspace-apply", type: "boolean", description: "Auto-apply changes on exit", default: false },
    { name: "--workspace-guard", type: "boolean", description: "Enable ACP claim enforcement", default: false },
  ],

  subcommands: {
    workspace: {
      description: "Manage FUSE workspace (diff, apply, discard, status)",
      usage: "  claudio workspace <diff|apply|discard|status>",
      async handler(args, pluginCtx) {
        const sub = args[0];

        if (!overlay) {
          console.error("Workspace not active. Start with --workspace.");
          return;
        }

        switch (sub) {
          case "diff": {
            const diffs = overlay.getDiff();
            if (diffs.length === 0) {
              console.log("No changes.");
              return;
            }
            for (const d of diffs) {
              const prefix = d.action === "added" ? "+" : d.action === "deleted" ? "-" : "~";
              console.log(`${prefix} ${d.path}`);
              if (d.diff) console.log(d.diff);
            }
            return;
          }
          case "apply": {
            const targetDir = args[1] || cloneDir;
            if (!targetDir) {
              console.error("No target directory. Pass path or workspace will apply to clone.");
              return;
            }
            overlay.applyToRepo(targetDir);
            console.log(`Applied changes to ${targetDir}`);
            return;
          }
          case "discard":
            overlay.discard();
            console.log("Workspace changes discarded.");
            return;
          case "status": {
            const status = overlay.getStatus();
            console.log(`Mounted: ${status.mounted}`);
            console.log(`Modified files: ${status.overlayFiles}`);
            console.log(`Deleted files: ${status.deletions}`);
            if (guard) {
              const claims = guard.getClaims();
              console.log(`ACP claims: ${claims.size}`);
            }
            return;
          }
          default:
            console.error("Usage: claudio workspace <diff|apply|discard|status>");
            return;
        }
      },
    },
  },

  async init(pluginCtx) {
    if (!pluginCtx.flags["--workspace"]) return;

    ctx = pluginCtx;
    const repoPath = pluginCtx.flags["--workspace-repo"] as string | undefined;
    const branch = (pluginCtx.flags["--workspace-branch"] as string) || "main";
    const enableGuard = pluginCtx.flags["--workspace-guard"] as boolean;

    // Determine base path: clone from URL, or use local path directly
    if (repoPath) {
      if (repoPath.startsWith("http") || repoPath.startsWith("git@")) {
        // Clone from remote
        cloneDir = mkdtempSync(join(tmpdir(), "claudio-ws-"));
        try {
          execFileSync("git", ["clone", "--depth=1", "--branch", branch, repoPath, cloneDir], {
            stdio: "pipe",
          });
        } catch (e: any) {
          console.error(`Failed to clone ${repoPath}: ${e.message}`);
          rmSync(cloneDir, { recursive: true, force: true });
          cloneDir = null;
          return;
        }
      } else if (existsSync(repoPath)) {
        // Use local path as base (read-only)
        cloneDir = repoPath;
      } else {
        console.error(`Workspace repo not found: ${repoPath}`);
        return;
      }
    } else {
      // Default: use current directory as base
      cloneDir = pluginCtx.cwd;
    }

    // Create mount point
    mountDir = mkdtempSync(join(tmpdir(), "claudio-mount-"));

    // Import and create overlay
    const { FuseOverlay } = await import("../workspace/fuse-overlay.js");
    overlay = new FuseOverlay({
      basePath: cloneDir,
      mountPath: mountDir,
      bus: pluginCtx.bus,
    });

    // Set up ACP guard if enabled
    if (enableGuard) {
      const { AcpFileGuard } = await import("../workspace/acp-guard.js");
      const agentId = (pluginCtx.bus.get("session.agentId") as string) || "default";
      const policy = "warn"; // Default to warn — can be overridden later
      guard = new AcpFileGuard({ bus: pluginCtx.bus, agentId, policy });
      overlay.setWriteGuard((path) => guard!.canWrite(path));
    }

    // Mount
    try {
      await overlay.mount();
      // Set workspace CWD on bus — core.ts reads this to override session CWD
      pluginCtx.bus.set("workspace.cwd", mountDir);
      console.error(`[workspace] Mounted at ${mountDir} (base: ${cloneDir})`);
    } catch (e: any) {
      console.error(`[workspace] Mount failed: ${e.message}`);
      overlay = null;
      rmSync(mountDir, { recursive: true, force: true });
      mountDir = null;
    }
  },

  async destroy() {
    if (overlay) {
      const autoApply = ctx?.flags["--workspace-apply"] as boolean;
      if (autoApply && cloneDir) {
        const diffs = overlay.getDiff();
        if (diffs.length > 0) {
          console.error(`[workspace] Auto-applying ${diffs.length} changes to ${cloneDir}`);
          overlay.applyToRepo(cloneDir);
        }
      }

      try {
        await overlay.unmount();
      } catch (e: any) {
        console.error(`[workspace] Unmount failed: ${e.message}`);
      }
      overlay = null;
    }

    // Clean up mount point
    if (mountDir) {
      try {
        rmSync(mountDir, { recursive: true, force: true });
      } catch {
        // May already be gone
      }
      mountDir = null;
    }

    // Clean up clone (only if we created it)
    if (cloneDir && cloneDir.startsWith(tmpdir())) {
      try {
        rmSync(cloneDir, { recursive: true, force: true });
      } catch {
        // May already be gone
      }
    }
    cloneDir = null;
    guard = null;
    ctx = null;
  },
};

export default plugin;

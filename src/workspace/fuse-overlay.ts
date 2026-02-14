/**
 * FUSE Overlay — copy-on-write filesystem for agent workspaces.
 *
 * Architecture:
 *   - Base layer: read-only git clone of a repository
 *   - Overlay: in-memory Map of modified/created files
 *   - Deletions: Set of whiteout paths (files deleted from base)
 *
 * Claude Code sees a normal directory, but:
 *   - Reads come from overlay first, then base
 *   - Writes go to overlay only (base is never modified)
 *   - Session ends → overlay = complete changeset (apply or discard)
 *
 * Requires: fuse-native (optionalDependency), libfuse3-dev, fuse3
 */

import { createRequire } from "node:module";
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import { join, relative, dirname, resolve } from "node:path";
import type { EventBus } from "../event-bus.js";

// ── Types ────────────────────────────────────────────────────────────

export interface OverlayEntry {
  content: Buffer;
  mode: number;
  mtime: Date;
  ctime: Date;
  /** Whether this is a directory */
  isDir: boolean;
}

export interface FileDiff {
  path: string;
  action: "added" | "modified" | "deleted";
  diff?: string;
}

export interface FuseOverlayOptions {
  basePath: string;
  mountPath: string;
  bus?: EventBus;
}

// ── Lazy fuse-native import ──────────────────────────────────────────

let Fuse: any = null;

function loadFuse(): any {
  if (Fuse) return Fuse;
  try {
    const require = createRequire(import.meta.url);
    Fuse = require("fuse-native");
    return Fuse;
  } catch {
    throw new Error(
      "fuse-native not installed. Install: npm install fuse-native\n" +
        "System deps: sudo apt install libfuse3-dev fuse3",
    );
  }
}

// ── FUSE Overlay ─────────────────────────────────────────────────────

export class FuseOverlay {
  readonly basePath: string;
  readonly mountPath: string;
  private bus?: EventBus;

  /** In-memory overlay: relative path → entry */
  private overlay = new Map<string, OverlayEntry>();
  /** Deleted files (whiteouts): relative paths */
  private deletions = new Set<string>();
  /** FUSE instance (null until mounted) */
  private fuse: any = null;
  /** Whether the filesystem is mounted */
  private mounted = false;
  /** Write guard callback (ACP claim enforcement) */
  private writeGuard?: (path: string) => boolean;

  constructor(opts: FuseOverlayOptions) {
    this.basePath = resolve(opts.basePath);
    this.mountPath = resolve(opts.mountPath);
    this.bus = opts.bus;
  }

  /** Set a write guard function (returns true if write is allowed) */
  setWriteGuard(guard: (path: string) => boolean): void {
    this.writeGuard = guard;
  }

  /** Mount the FUSE filesystem */
  async mount(): Promise<void> {
    const FuseClass = loadFuse();

    mkdirSync(this.mountPath, { recursive: true });

    const self = this;
    const ops = {
      readdir(path: string, cb: (err: number, names?: string[]) => void) {
        try {
          const names = self.doReaddir(path);
          cb(0, names);
        } catch {
          cb(-2); // ENOENT
        }
      },
      getattr(path: string, cb: (err: number, stat?: any) => void) {
        try {
          const stat = self.doGetattr(path);
          cb(0, stat);
        } catch {
          cb(-2); // ENOENT
        }
      },
      read(
        path: string,
        fd: number,
        buf: Buffer,
        len: number,
        pos: number,
        cb: (bytesRead: number) => void,
      ) {
        try {
          const bytesRead = self.doRead(path, buf, len, pos);
          cb(bytesRead);
        } catch {
          cb(0);
        }
      },
      write(
        path: string,
        fd: number,
        buf: Buffer,
        len: number,
        pos: number,
        cb: (bytesWritten: number) => void,
      ) {
        try {
          const bytesWritten = self.doWrite(path, buf, len, pos);
          cb(bytesWritten);
        } catch (e: any) {
          if (e.code === "EACCES") {
            cb(-13); // EACCES
          } else {
            cb(0);
          }
        }
      },
      create(path: string, mode: number, cb: (err: number, fd?: number) => void) {
        try {
          self.doCreate(path, mode);
          cb(0, 0);
        } catch (e: any) {
          cb(e.code === "EACCES" ? -13 : -2);
        }
      },
      truncate(path: string, size: number, cb: (err: number) => void) {
        try {
          self.doTruncate(path, size);
          cb(0);
        } catch (e: any) {
          cb(e.code === "EACCES" ? -13 : -2);
        }
      },
      unlink(path: string, cb: (err: number) => void) {
        try {
          self.doUnlink(path);
          cb(0);
        } catch (e: any) {
          cb(e.code === "EACCES" ? -13 : -2);
        }
      },
      mkdir(path: string, mode: number, cb: (err: number) => void) {
        try {
          self.doMkdir(path, mode);
          cb(0);
        } catch {
          cb(-2);
        }
      },
      rmdir(path: string, cb: (err: number) => void) {
        try {
          self.doRmdir(path);
          cb(0);
        } catch {
          cb(-2);
        }
      },
      rename(src: string, dest: string, cb: (err: number) => void) {
        try {
          self.doRename(src, dest);
          cb(0);
        } catch (e: any) {
          cb(e.code === "EACCES" ? -13 : -2);
        }
      },
      chmod(path: string, mode: number, cb: (err: number) => void) {
        try {
          self.doChmod(path, mode);
          cb(0);
        } catch {
          cb(-2);
        }
      },
      utimens(path: string, atime: any, mtime: any, cb: (err: number) => void) {
        // Accept silently — we track mtime in overlay
        cb(0);
      },
      access(path: string, mode: number, cb: (err: number) => void) {
        try {
          self.doGetattr(path);
          cb(0);
        } catch {
          cb(-2);
        }
      },
      open(path: string, flags: number, cb: (err: number, fd?: number) => void) {
        try {
          self.doGetattr(path); // Verify exists
          cb(0, 0);
        } catch {
          cb(-2);
        }
      },
      release(path: string, fd: number, cb: (err: number) => void) {
        cb(0);
      },
      statfs(path: string, cb: (err: number, stat?: any) => void) {
        cb(0, {
          bsize: 4096,
          frsize: 4096,
          blocks: 1000000,
          bfree: 500000,
          bavail: 500000,
          files: 100000,
          ffree: 50000,
          favail: 50000,
          fsid: 0,
          flag: 0,
          namemax: 255,
        });
      },
      symlink(target: string, path: string, cb: (err: number) => void) {
        cb(-38); // ENOSYS — not supported
      },
      readlink(path: string, cb: (err: number, link?: string) => void) {
        cb(-38);
      },
    };

    this.fuse = new FuseClass(this.mountPath, ops, { force: true, displayFolder: true });

    return new Promise<void>((resolve, reject) => {
      this.fuse.mount((err: Error | null) => {
        if (err) {
          reject(new Error(`FUSE mount failed: ${err.message}`));
        } else {
          this.mounted = true;
          this.bus?.emit("workspace.mounted", { mountPath: this.mountPath, basePath: this.basePath });
          resolve();
        }
      });
    });
  }

  /** Unmount the FUSE filesystem */
  async unmount(): Promise<void> {
    if (!this.fuse || !this.mounted) return;
    return new Promise<void>((resolve, reject) => {
      this.fuse.unmount((err: Error | null) => {
        this.mounted = false;
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /** Get a diff of all overlay changes vs base */
  getDiff(): FileDiff[] {
    const diffs: FileDiff[] = [];

    // Modified/added files
    for (const [path, entry] of this.overlay) {
      if (entry.isDir) continue;
      const baseExists = this.baseFileExists(path);
      if (baseExists) {
        const baseContent = this.readBaseFile(path);
        if (baseContent && !entry.content.equals(baseContent)) {
          diffs.push({
            path,
            action: "modified",
            diff: this.createUnifiedDiff(path, baseContent, entry.content),
          });
        }
      } else {
        diffs.push({
          path,
          action: "added",
          diff: `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${entry.content.toString("utf-8")}`,
        });
      }
    }

    // Deleted files
    for (const path of this.deletions) {
      diffs.push({ path, action: "deleted" });
    }

    return diffs.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Apply overlay changes to a target directory */
  applyToRepo(targetDir: string): void {
    const target = resolve(targetDir);

    // Apply modifications and additions
    for (const [path, entry] of this.overlay) {
      const fullPath = join(target, path);
      if (entry.isDir) {
        mkdirSync(fullPath, { recursive: true });
      } else {
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, entry.content, { mode: entry.mode });
      }
    }

    // Apply deletions
    for (const path of this.deletions) {
      const fullPath = join(target, path);
      try {
        unlinkSync(fullPath);
      } catch {
        // Already gone
      }
    }

    this.bus?.emit("workspace.applied", { targetDir, changes: this.getDiff().length });
  }

  /** Discard all overlay changes */
  discard(): void {
    this.overlay.clear();
    this.deletions.clear();
    this.bus?.emit("workspace.discarded", {});
  }

  /** Get overlay stats */
  getStatus(): { overlayFiles: number; deletions: number; mounted: boolean } {
    return {
      overlayFiles: [...this.overlay.values()].filter((e) => !e.isDir).length,
      deletions: this.deletions.size,
      mounted: this.mounted,
    };
  }

  // ── FUSE operation implementations ─────────────────────────────────

  private doReaddir(fusePath: string): string[] {
    const relPath = fusePath === "/" ? "" : fusePath.slice(1);
    const names = new Set<string>();

    // Read from base
    const baseFull = join(this.basePath, relPath);
    try {
      for (const entry of readdirSync(baseFull)) {
        const childRel = relPath ? `${relPath}/${entry}` : entry;
        if (!this.deletions.has(childRel)) {
          names.add(entry);
        }
      }
    } catch {
      // Base dir may not exist
    }

    // Read from overlay
    const prefix = relPath ? relPath + "/" : "";
    for (const [path] of this.overlay) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const name = rest.split("/")[0];
      if (name) names.add(name);
    }

    return [...names].sort();
  }

  private doGetattr(fusePath: string): any {
    const relPath = fusePath === "/" ? "" : fusePath.slice(1);

    // Root directory
    if (relPath === "") {
      return {
        mtime: new Date(),
        atime: new Date(),
        ctime: new Date(),
        size: 4096,
        mode: 0o40755,
        uid: process.getuid?.() ?? 1000,
        gid: process.getgid?.() ?? 1000,
      };
    }

    // Check deletions
    if (this.deletions.has(relPath)) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }

    // Check overlay
    const entry = this.overlay.get(relPath);
    if (entry) {
      return {
        mtime: entry.mtime,
        atime: entry.mtime,
        ctime: entry.ctime,
        size: entry.isDir ? 4096 : entry.content.length,
        mode: entry.isDir ? 0o40755 : entry.mode,
        uid: process.getuid?.() ?? 1000,
        gid: process.getgid?.() ?? 1000,
      };
    }

    // Check if it's an overlay directory (implicit from child entries)
    const prefix = relPath + "/";
    for (const path of this.overlay.keys()) {
      if (path.startsWith(prefix)) {
        return {
          mtime: new Date(),
          atime: new Date(),
          ctime: new Date(),
          size: 4096,
          mode: 0o40755,
          uid: process.getuid?.() ?? 1000,
          gid: process.getgid?.() ?? 1000,
        };
      }
    }

    // Check base
    const baseFull = join(this.basePath, relPath);
    try {
      const stat = statSync(baseFull);
      return {
        mtime: stat.mtime,
        atime: stat.atime,
        ctime: stat.ctime,
        size: stat.size,
        mode: stat.mode,
        uid: stat.uid,
        gid: stat.gid,
      };
    } catch {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
  }

  private doRead(fusePath: string, buf: Buffer, len: number, pos: number): number {
    const relPath = fusePath.slice(1);
    let content: Buffer;

    // Check overlay first
    const entry = this.overlay.get(relPath);
    if (entry && !entry.isDir) {
      content = entry.content;
    } else {
      // Read from base
      const baseFull = join(this.basePath, relPath);
      content = readFileSync(baseFull);
    }

    const slice = content.subarray(pos, pos + len);
    slice.copy(buf);
    return slice.length;
  }

  private doWrite(fusePath: string, buf: Buffer, len: number, pos: number): number {
    const relPath = fusePath.slice(1);

    // Write guard (ACP claim enforcement)
    if (this.writeGuard && !this.writeGuard(relPath)) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }

    let entry = this.overlay.get(relPath);
    if (!entry) {
      // Copy-on-write: first write copies base to overlay
      let baseContent = Buffer.alloc(0);
      const baseFull = join(this.basePath, relPath);
      try {
        baseContent = readFileSync(baseFull);
      } catch {
        // New file
      }
      entry = {
        content: baseContent,
        mode: 0o100644,
        mtime: new Date(),
        ctime: new Date(),
        isDir: false,
      };
      this.overlay.set(relPath, entry);
    }

    // Extend buffer if write position + length exceeds current size
    if (pos + len > entry.content.length) {
      const newBuf = Buffer.alloc(pos + len);
      entry.content.copy(newBuf);
      entry.content = newBuf;
    }

    buf.copy(entry.content, pos, 0, len);
    entry.mtime = new Date();

    // Emit file change event
    const action = this.baseFileExists(relPath) ? "modified" : "added";
    this.bus?.emit("workspace.diff", { path: relPath, action });

    return len;
  }

  private doCreate(fusePath: string, mode: number): void {
    const relPath = fusePath.slice(1);

    if (this.writeGuard && !this.writeGuard(relPath)) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }

    this.deletions.delete(relPath);
    this.overlay.set(relPath, {
      content: Buffer.alloc(0),
      mode: mode || 0o100644,
      mtime: new Date(),
      ctime: new Date(),
      isDir: false,
    });
  }

  private doTruncate(fusePath: string, size: number): void {
    const relPath = fusePath.slice(1);

    if (this.writeGuard && !this.writeGuard(relPath)) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }

    let entry = this.overlay.get(relPath);
    if (!entry) {
      // Copy-on-write
      let baseContent = Buffer.alloc(0);
      try {
        baseContent = readFileSync(join(this.basePath, relPath));
      } catch {
        // ok
      }
      entry = {
        content: baseContent,
        mode: 0o100644,
        mtime: new Date(),
        ctime: new Date(),
        isDir: false,
      };
      this.overlay.set(relPath, entry);
    }

    if (size < entry.content.length) {
      entry.content = entry.content.subarray(0, size);
    } else if (size > entry.content.length) {
      const newBuf = Buffer.alloc(size);
      entry.content.copy(newBuf);
      entry.content = newBuf;
    }
    entry.mtime = new Date();
  }

  private doUnlink(fusePath: string): void {
    const relPath = fusePath.slice(1);

    if (this.writeGuard && !this.writeGuard(relPath)) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }

    this.overlay.delete(relPath);
    if (this.baseFileExists(relPath)) {
      this.deletions.add(relPath);
    }

    this.bus?.emit("workspace.diff", { path: relPath, action: "deleted" });
  }

  private doMkdir(fusePath: string, mode: number): void {
    const relPath = fusePath.slice(1);
    this.overlay.set(relPath, {
      content: Buffer.alloc(0),
      mode: mode || 0o40755,
      mtime: new Date(),
      ctime: new Date(),
      isDir: true,
    });
  }

  private doRmdir(fusePath: string): void {
    const relPath = fusePath.slice(1);
    this.overlay.delete(relPath);
    if (this.baseDirExists(relPath)) {
      this.deletions.add(relPath);
    }
  }

  private doRename(srcPath: string, destPath: string): void {
    const srcRel = srcPath.slice(1);
    const destRel = destPath.slice(1);

    if (this.writeGuard && !this.writeGuard(destRel)) {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    }

    // Move overlay entry
    const entry = this.overlay.get(srcRel);
    if (entry) {
      this.overlay.delete(srcRel);
      this.overlay.set(destRel, entry);
    } else {
      // Copy from base to overlay
      try {
        const content = readFileSync(join(this.basePath, srcRel));
        const stat = statSync(join(this.basePath, srcRel));
        this.overlay.set(destRel, {
          content,
          mode: stat.mode,
          mtime: new Date(),
          ctime: new Date(),
          isDir: stat.isDirectory(),
        });
      } catch {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    }

    // Mark source as deleted if it was in base
    if (this.baseFileExists(srcRel)) {
      this.deletions.add(srcRel);
    }
    this.deletions.delete(destRel);
  }

  private doChmod(fusePath: string, mode: number): void {
    const relPath = fusePath === "/" ? "" : fusePath.slice(1);
    if (!relPath) return;

    const entry = this.overlay.get(relPath);
    if (entry) {
      entry.mode = mode;
    }
    // For base files, we'd need to copy-on-write, but chmod is low priority
  }

  // ── Helpers ────────────────────────────────────────────────────────

  private baseFileExists(relPath: string): boolean {
    try {
      statSync(join(this.basePath, relPath));
      return true;
    } catch {
      return false;
    }
  }

  private baseDirExists(relPath: string): boolean {
    try {
      const stat = statSync(join(this.basePath, relPath));
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  private readBaseFile(relPath: string): Buffer | null {
    try {
      return readFileSync(join(this.basePath, relPath));
    } catch {
      return null;
    }
  }

  private createUnifiedDiff(path: string, oldContent: Buffer, newContent: Buffer): string {
    const oldLines = oldContent.toString("utf-8").split("\n");
    const newLines = newContent.toString("utf-8").split("\n");

    // Simple line-by-line diff (not optimal but functional)
    const header = `--- a/${path}\n+++ b/${path}`;
    const hunks: string[] = [];

    let i = 0;
    let j = 0;
    while (i < oldLines.length || j < newLines.length) {
      if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
        i++;
        j++;
        continue;
      }
      // Found a difference
      hunks.push(`@@ -${i + 1} +${j + 1} @@`);
      if (i < oldLines.length) hunks.push(`-${oldLines[i++]}`);
      if (j < newLines.length) hunks.push(`+${newLines[j++]}`);
    }

    return hunks.length > 0 ? `${header}\n${hunks.join("\n")}` : "";
  }
}

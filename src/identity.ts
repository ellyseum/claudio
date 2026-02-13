import { readFile, readdir, symlink, unlink, mkdir, stat, lstat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

interface IdentityConfig {
  [identity: string]: {
    sees: string[];
  };
}

const DEFAULT_CONFIG: IdentityConfig = {
  claude: { sees: ["shared", "claude"] },
};

/**
 * Assemble a filtered memory view based on identity.
 *
 * Memory layout in .context/memory/:
 *   MEMORY.md              ← shared, always visible
 *   shared/                ← visible to all identities
 *   claude/                ← only visible to identities whose "sees" includes "claude"
 *   claudio/               ← only visible to identities whose "sees" includes "claudio"
 *
 * The assembled view is written to .context/memory/_active/ which is what
 * the brain-surgery symlink should point to. Files from visible namespaces
 * are symlinked into _active/.
 */
export async function assembleMemory(
  identity: string,
  cwd: string
): Promise<void> {
  const memoryDir = path.join(cwd, ".context", "memory");
  if (!existsSync(memoryDir)) return;

  // Load identity config
  const config = await loadIdentityConfig(memoryDir);

  // Determine what this identity can see
  const visibleNamespaces = config[identity]?.sees ?? ["shared", identity];

  // Create active view directory
  const activeDir = path.join(memoryDir, "_active");
  await mkdir(activeDir, { recursive: true });

  // Clean existing symlinks in _active/
  if (existsSync(activeDir)) {
    const existing = await readdir(activeDir);
    for (const file of existing) {
      const filePath = path.join(activeDir, file);
      const fileStat = await lstat(filePath);
      if (fileStat.isSymbolicLink()) {
        await unlink(filePath);
      }
    }
  }

  // Always link root MEMORY.md
  const rootMemory = path.join(memoryDir, "MEMORY.md");
  if (existsSync(rootMemory)) {
    await safeSymlink(rootMemory, path.join(activeDir, "MEMORY.md"));
  }

  // Link files from each visible namespace
  for (const ns of visibleNamespaces) {
    const nsDir = path.join(memoryDir, ns);
    if (!existsSync(nsDir)) continue;

    const nsStat = await stat(nsDir);
    if (!nsStat.isDirectory()) continue;

    const files = await readdir(nsDir);
    for (const file of files) {
      if (!file.endsWith(".md")) continue;
      const src = path.join(nsDir, file);
      // Prefix with namespace to avoid collisions: shared--arch.md
      const dest = path.join(activeDir, `${ns}--${file}`);
      await safeSymlink(src, dest);
    }
  }
}

async function loadIdentityConfig(
  memoryDir: string
): Promise<IdentityConfig> {
  const configPath = path.join(memoryDir, ".identities.json");
  if (!existsSync(configPath)) return DEFAULT_CONFIG;

  const raw = await readFile(configPath, "utf-8");
  return JSON.parse(raw);
}

async function safeSymlink(src: string, dest: string): Promise<void> {
  try {
    await unlink(dest);
  } catch {
    // didn't exist, fine
  }
  await symlink(src, dest);
}

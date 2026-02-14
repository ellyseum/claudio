/**
 * ACP File Guard — enforces ACP claim requirements at the FUSE level.
 *
 * In multi-agent mode, agents must claim files (via waggle) before writing.
 * This guard intercepts FUSE write operations and checks the claims store.
 *
 * Policies:
 *   - "block": reject writes to unclaimed files (EACCES)
 *   - "warn": allow writes but emit bus event
 *   - "auto-claim": automatically claim the file, then allow
 *
 * Integrates with incubator's claims store via bus events or direct ACP SDK.
 */

import type { EventBus } from "../event-bus.js";

export type GuardPolicy = "block" | "warn" | "auto-claim";

export interface AcpFileGuardOptions {
  bus: EventBus;
  agentId: string;
  policy?: GuardPolicy;
}

export class AcpFileGuard {
  private bus: EventBus;
  private agentId: string;
  private policy: GuardPolicy;

  /** Local claims cache: file path → agent ID that holds the claim */
  private claims = new Map<string, string>();

  constructor(opts: AcpFileGuardOptions) {
    this.bus = opts.bus;
    this.agentId = opts.agentId;
    this.policy = opts.policy ?? "warn";

    // Listen for claim updates from ACP
    this.bus.on("acp.claim", (data: unknown) => {
      const { resource, agentId } = data as { resource: string; agentId: string };
      if (resource.startsWith("file:")) {
        this.claims.set(resource.slice(5), agentId);
      }
    });

    this.bus.on("acp.release", (data: unknown) => {
      const { resource } = data as { resource: string };
      if (resource.startsWith("file:")) {
        this.claims.delete(resource.slice(5));
      }
    });
  }

  /**
   * Check if a write to the given path is allowed.
   * Returns true if allowed, false if blocked.
   */
  canWrite(path: string): boolean {
    const holder = this.claims.get(path);

    // No claim on this file — check policy
    if (!holder) {
      switch (this.policy) {
        case "block":
          this.emitBlocked(path, undefined);
          return false;
        case "warn":
          this.emitBlocked(path, undefined);
          return true;
        case "auto-claim":
          this.claims.set(path, this.agentId);
          this.bus.emit("acp.claim", { resource: `file:${path}`, agentId: this.agentId });
          return true;
      }
    }

    // Claimed by this agent — allow
    if (holder === this.agentId) {
      return true;
    }

    // Claimed by another agent — block or warn
    this.emitBlocked(path, holder);
    return this.policy !== "block";
  }

  /** Update policy at runtime */
  setPolicy(policy: GuardPolicy): void {
    this.policy = policy;
  }

  /** Get current claims snapshot */
  getClaims(): Map<string, string> {
    return new Map(this.claims);
  }

  private emitBlocked(path: string, claimHolder: string | undefined): void {
    this.bus.emit("workspace.claim_blocked", {
      path,
      agentId: this.agentId,
      claimHolder,
    });
  }
}

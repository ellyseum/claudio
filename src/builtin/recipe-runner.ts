/**
 * Recipe Runner plugin — wires RecipeExecutor to the plugin system.
 *
 * - Creates RecipeExecutor on init
 * - Feeds PTY output via onStdout
 * - Exposes executor on bus for web-server to use
 * - Handles --clio flag for .clio script execution
 */

import { readFileSync } from "node:fs";
import { RecipeExecutor } from "../recipes/engine.js";
import { parseClio } from "../clio/parser.js";
import { ClioExecutor } from "../clio/executor.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let executor: RecipeExecutor | null = null;
let ctx: PluginContext | null = null;

const plugin: ClaudioPlugin = {
  name: "recipe-runner",
  description: "Recipe execution engine",

  // Run after session-parser (needs bus state) but before ralph
  order: { priority: -40, after: ["session-parser"], before: ["ralph"] },

  flags: [
    { name: "--clio", type: "string", description: "Run a .clio recipe playlist file" },
  ],

  async init(pluginCtx) {
    ctx = pluginCtx;
    executor = new RecipeExecutor(
      (data) => pluginCtx.write(data),
      pluginCtx.bus,
    );

    // Expose executor on bus for web-server and other plugins
    pluginCtx.bus.set("recipe.executor", executor);

    // Handle --clio flag: run script after session starts
    const clioPath = pluginCtx.flags["--clio"] as string | undefined;
    if (clioPath) {
      // Defer execution until session is ready (prompt appears)
      // We wait for first session event or a short delay
      const runClio = async () => {
        pluginCtx.bus.off("session", runClio);
        if (clioTimer) { clearTimeout(clioTimer); clioTimer = null; }

        const { console: cc } = await import("../console.js");
        try {
          const yaml = readFileSync(clioPath, "utf-8");
          const script = parseClio(yaml);
          cc.info(`Running .clio: ${script.name || clioPath}`);

          const clioExec = new ClioExecutor(executor!, pluginCtx.bus);
          const result = await clioExec.run(script);

          if (result.ok) {
            cc.info(`Clio complete: ${script.name || clioPath}`);
          } else {
            cc.error(`Clio failed: ${result.error}`);
          }
        } catch (err: unknown) {
          cc.error(`Clio error: ${err instanceof Error ? err.message : "Unknown error"}`);
        }
      };

      // Wait for session to be ready (first "session" bus event)
      pluginCtx.bus.on("session", runClio);
      // Fallback: run after 5s even if no session event
      let clioTimer: ReturnType<typeof setTimeout> | null = setTimeout(runClio, 5000);
    }
  },

  onStdout(data) {
    executor?.feedOutput(data);
  },

  async destroy() {
    executor = null;
    ctx = null;
  },
};

export default plugin;

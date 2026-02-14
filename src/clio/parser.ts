/**
 * .clio parser — minimal YAML subset parser for recipe playlists.
 *
 * Supports the clio step format (simple key-value list items).
 * No external YAML dependency — parses the specific subset clio needs.
 *
 * Example .clio file:
 *   name: "Fix Auth Bug"
 *   steps:
 *     - mode: bypass
 *     - model: opus
 *       thinking: 3
 *     - prompt: |
 *         Fix the bug in auth.ts
 *     - wait: idle
 *       timeout: 300
 *     - ralph: true
 *       task: "Clean up TODOs"
 */

export interface ClioStep {
  // Model switching
  model?: string;
  thinking?: number;
  // Permission mode
  mode?: string;
  // Prompt submission
  prompt?: string;
  // Wait for idle
  wait?: "idle";
  timeout?: number;
  // Interrupt
  interrupt?: boolean;
  // Approve/reject
  approve?: "plan" | "tool";
  reject?: "plan" | "tool";
  // Ralph control
  ralph?: boolean;
  task?: string;
  max_iterations?: number;
  // Delay
  delay?: number;
}

export interface ClioScript {
  name: string;
  steps: ClioStep[];
}

/** Parse a .clio YAML file into a ClioScript */
export function parseClio(content: string): ClioScript {
  const lines = content.split("\n");
  let name = "";
  const steps: ClioStep[] = [];
  let inSteps = false;
  let currentStep: ClioStep | null = null;
  let inMultiline = false;
  let multilineKey = "";
  let multilineValue = "";
  let multilineIndent = 0;

  for (const line of lines) {
    const trimmed = line.trimEnd();

    // Handle multiline values (YAML | syntax)
    if (inMultiline) {
      const lineIndent = line.search(/\S/);
      if (lineIndent >= multilineIndent || trimmed === "") {
        multilineValue += (multilineValue ? "\n" : "") +
          (trimmed === "" ? "" : line.slice(multilineIndent));
        continue;
      }
      // Multiline ended — save value and fall through to process current line
      if (currentStep) {
        (currentStep as Record<string, unknown>)[multilineKey] = multilineValue.trim();
      }
      inMultiline = false;
    }

    // Skip empty lines and comments
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    // Top-level name:
    const nameMatch = trimmed.match(/^name:\s*"?([^"]*)"?\s*$/);
    if (nameMatch && !inSteps) {
      name = nameMatch[1];
      continue;
    }

    // Top-level steps:
    if (trimmed === "steps:" || trimmed === "steps: ") {
      inSteps = true;
      continue;
    }

    if (!inSteps) continue;

    // New step: starts with "  - "
    const stepMatch = trimmed.match(/^\s*-\s+(\w+):\s*(.*)/);
    if (stepMatch) {
      // Save previous step
      if (currentStep) steps.push(currentStep);
      currentStep = {};

      const key = stepMatch[1];
      const rawVal = stepMatch[2].trim();

      // Check for multiline (YAML pipe |)
      if (rawVal === "|" || rawVal === "|+") {
        inMultiline = true;
        multilineKey = key;
        multilineValue = "";
        multilineIndent = line.search(/\S/) + 4; // indent after "- key: |"
        continue;
      }

      setStepValue(currentStep, key, rawVal);
      continue;
    }

    // Continuation key on same step: "    key: value"
    const contMatch = trimmed.match(/^\s+(\w+):\s*(.*)/);
    if (contMatch && currentStep && !trimmed.match(/^\s*-/)) {
      const key = contMatch[1];
      const rawVal = contMatch[2].trim();

      if (rawVal === "|" || rawVal === "|+") {
        inMultiline = true;
        multilineKey = key;
        multilineValue = "";
        multilineIndent = line.search(/\S/) + 4;
        continue;
      }

      setStepValue(currentStep, key, rawVal);
    }
  }

  // Flush last multiline
  if (inMultiline && currentStep) {
    (currentStep as Record<string, unknown>)[multilineKey] = multilineValue.trim();
  }

  // Flush last step
  if (currentStep) steps.push(currentStep);

  return { name, steps };
}

function setStepValue(step: ClioStep, key: string, raw: string): void {
  // Strip quotes
  const val = raw.replace(/^["']|["']$/g, "");

  switch (key) {
    case "model":
    case "mode":
    case "prompt":
    case "task":
      (step as Record<string, unknown>)[key] = val;
      break;
    case "wait":
      step.wait = val as "idle";
      break;
    case "approve":
    case "reject":
      (step as Record<string, unknown>)[key] = val as "plan" | "tool";
      break;
    case "thinking":
    case "timeout":
    case "delay":
    case "max_iterations":
      (step as Record<string, unknown>)[key] = parseInt(val, 10) || 0;
      break;
    case "ralph":
    case "interrupt":
      (step as Record<string, unknown>)[key] = val === "true" || val === "yes";
      break;
  }
}

// Example claudeio hook config
// Drop this file in your project root as claudeio.config.mjs

export default [
  {
    name: "greet",
    pattern: /Welcome to Claude Code/,
    handler: (match, write) => {
      console.log("\n🇪🇸 ¡Hola primo! Claudeio is watching.\n");
    },
    once: true,
  },
  {
    name: "git-commit-detected",
    pattern: /git commit/,
    handler: (match, write) => {
      console.log("\n🇪🇸 Claudeio noticed a git commit!\n");
    },
  },
  {
    name: "test-failure",
    pattern: /FAIL|failed|error.*test/i,
    handler: (match, write) => {
      console.log("\n🇪🇸 Ay caramba! Claudeio detected a test failure.\n");
    },
  },
];

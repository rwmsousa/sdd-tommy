import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import prompts from "prompts";

import { SRC } from "./constants.mjs";
import { installClaudeCode } from "./installers/claude-code.mjs";
import { installCursor } from "./installers/cursor.mjs";
import { installGithubCopilot } from "./installers/github-copilot.mjs";
import { configureMcp, readTommyConfig } from "./installers/mcp-config.mjs";
import {
  configureIntegrations,
  detectPrerequisites,
  installManagedTools,
  missingManagedTools,
  printDoctor,
} from "./installers/prerequisites.mjs";
import { syncTommyRuntime } from "./installers/tommy-runtime.mjs";
import { createReport, printSummary } from "./lib/report.mjs";

function onCancel() {
  console.log("\n[Tommy] Installation cancelled.");
  process.exit(0);
}

function resolveTargetDir(rawDir) {
  const targetDir = path.resolve(rawDir);

  if (fs.existsSync(targetDir)) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`${targetDir} exists and is not a directory.`);
    }
  } else {
    fs.mkdirSync(targetDir, { recursive: true });
    console.log(`[Tommy] Created directory ${targetDir}`);
  }

  if (!fs.existsSync(path.join(targetDir, ".git"))) {
    console.log(`[Tommy] Note: ${targetDir} is not a git repository — Tommy still works, but branch-based workflows won't apply.`);
  }

  return targetDir;
}

export async function runInstall() {
  const { tools } = await prompts(
    {
      type: "multiselect",
      name: "tools",
      message: "Which tools do you want to install Tommy for?",
      choices: [
        { title: "Claude Code (global, ~/.claude)", value: "claude-code", selected: false },
        { title: "Cursor (this project)", value: "cursor", selected: false },
        { title: "GitHub Copilot (this project)", value: "github-copilot", selected: false },
      ],
      min: 1,
      hint: "Space to select, Enter to confirm",
    },
    { onCancel }
  );

  const needsProjectDir = tools.includes("cursor") || tools.includes("github-copilot");
  let targetDir = null;

  if (needsProjectDir) {
    const { targetDir: rawDir } = await prompts(
      { type: "text", name: "targetDir", message: "Project directory to install into", initial: process.cwd() },
      { onCancel }
    );
    targetDir = resolveTargetDir(rawDir);
  } else {
    const { scaffoldTommy } = await prompts(
      {
        type: "confirm",
        name: "scaffoldTommy",
        message: "Also set up the shared .tommy/ runtime (scripts + templates) in a project now?",
        initial: true,
      },
      { onCancel }
    );
    if (scaffoldTommy) {
      const { targetDir: rawDir } = await prompts(
        { type: "text", name: "targetDir", message: "Project directory", initial: process.cwd() },
        { onCancel }
      );
      targetDir = resolveTargetDir(rawDir);
    }
  }

  // MCP wiring only matters for Claude Code (it's the only tool that needs a
  // choice — .mcp.json at the root vs. .tommy/mcp.json only). Cursor and
  // GitHub Copilot each get their own native projection unconditionally when
  // selected, no wiring question needed.
  let mcpWiring = null;
  if (targetDir && tools.includes("claude-code")) {
    const existingWiring = readTommyConfig(targetDir).mcp?.wiring;
    if (existingWiring) {
      mcpWiring = existingWiring;
      console.log(`[Tommy] MCP wiring already set for this project: ${mcpWiring} (.tommy/config.json)`);
    } else {
      const { wiring } = await prompts(
        {
          type: "select",
          name: "wiring",
          message: "How should this project's MCP servers (.tommy/mcp.json) reach Claude Code?",
          choices: [
            {
              title: "Generate .mcp.json at the project root (native auto-load — recommended)",
              value: "root-file",
            },
            {
              title: "Keep it only inside .tommy/ (launch with: claude --mcp-config .tommy/mcp.json)",
              value: "tommy-only",
            },
          ],
          initial: 0,
        },
        { onCancel }
      );
      mcpWiring = wiring;
    }
  }

  // RTK and Graphify are part of the supported setup, but installing them runs
  // their official downloaded installers and changes the tools' global hooks —
  // so it is one explicit confirmation, defaulting to yes. Declining (or a
  // failure: no network, no permission, Windows) never aborts the install.
  console.log("");
  const prerequisites = detectPrerequisites();
  printDoctor(prerequisites);
  const missingManaged = missingManagedTools(prerequisites);
  const { setupPrerequisites } = await prompts(
    {
      type: "confirm",
      name: "setupPrerequisites",
      message:
        missingManaged.length > 0
          ? `Install ${missingManaged.map((t) => t.name).join(", ")} (user space, ~/.local/bin) and configure RTK + Graphify for the selected tools? (required by Tommy)`
          : "Configure RTK + Graphify for the selected tools? (required by Tommy)",
      initial: true,
    },
    { onCancel }
  );

  console.log("");
  console.log("[Tommy] About to install:");
  for (const tool of tools) {
    if (tool === "claude-code") {
      console.log(`  - Claude Code -> ${path.join(os.homedir(), ".claude")} (global)`);
    } else if (tool === "cursor") {
      console.log(`  - Cursor -> ${path.join(targetDir, ".cursor")}`);
    } else if (tool === "github-copilot") {
      console.log(`  - GitHub Copilot -> ${path.join(targetDir, ".github")}`);
    }
  }
  if (targetDir) {
    console.log(`  - Shared .tommy/ runtime (scripts + templates) -> ${path.join(targetDir, ".tommy")}`);
    console.log(`  - Project MCP config (canonical) -> ${path.join(targetDir, ".tommy", "mcp.json")}`);
    if (tools.includes("claude-code")) {
      console.log(
        `    -> Claude Code: ${mcpWiring === "root-file" ? path.join(targetDir, ".mcp.json") : "no root file (--mcp-config .tommy/mcp.json)"} (wiring: ${mcpWiring})`
      );
    }
    if (tools.includes("cursor")) {
      console.log(`    -> Cursor: ${path.join(targetDir, ".cursor", "mcp.json")}`);
    }
    if (tools.includes("github-copilot")) {
      console.log(`    -> GitHub Copilot/VS Code: ${path.join(targetDir, ".vscode", "mcp.json")}`);
    }
  }
  if (setupPrerequisites) {
    if (missingManaged.length > 0) {
      console.log(`  - Prerequisites -> ${missingManaged.map((t) => t.name).join(", ")} (official installers, user space)`);
    }
    console.log("  - RTK hooks and Graphify skill/rules for the selected tools (via their own CLIs)");
    if (tools.includes("claude-code")) console.log("  - i-have-adhd plugin for Claude Code (claude plugin install i-have-adhd@i-have-adhd)");
  }
  console.log("  Existing JSON configs are merged, never blindly overwritten; any changed file is backed up first.");
  console.log("");

  const { proceed } = await prompts(
    { type: "confirm", name: "proceed", message: "Proceed?", initial: true },
    { onCancel }
  );
  if (!proceed) onCancel();

  const report = createReport();

  if (tools.includes("claude-code")) {
    installClaudeCode(SRC.claudeCode, os.homedir(), report);
  }
  if (tools.includes("cursor")) {
    installCursor(SRC.cursor, targetDir, report);
  }
  if (tools.includes("github-copilot")) {
    installGithubCopilot(SRC.githubCopilot, targetDir, report);
  }
  if (targetDir) {
    syncTommyRuntime(SRC.common, targetDir, report);
    configureMcp(targetDir, mcpWiring, report, {
      claudeCode: tools.includes("claude-code"),
      cursor: tools.includes("cursor"),
      githubCopilot: tools.includes("github-copilot"),
    });
  }

  if (setupPrerequisites) {
    installManagedTools(prerequisites, report);
    configureIntegrations(tools, targetDir, report);
  } else {
    report.notes.push("Pré-requisitos RTK/Graphify não configurados (recusado). Tommy funciona em modo degradado; rode `npx sdd-tommy@latest` de novo para configurá-los.");
  }

  printSummary(report);
  console.log("[Tommy] Installation complete.");
}

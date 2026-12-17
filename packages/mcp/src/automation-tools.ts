import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AutomationProposal } from "@openorc/protocol";

export interface AutomationTools {
  /** Saves an automation the agent wrote, switched off, and answers with what to tell the person. */
  create(runId: string, proposal: AutomationProposal): Promise<{ id: string; message: string }>;
}

const DESCRIPTION = [
  'Write an automation for this project: when something happens, OpenOrc does the steps by itself, with nobody watching. Use it when the person asks for something to happen from now on, such as "when an issue is opened, make a task for it" or "watch the release build and fix it when it fails". It is saved switched off and the person turns it on under Automations, so tell them you wrote it and what it does.',
  '`when` is what sets it off. A pull request on the project\'s GitHub repository that is opened, merged, or whose checks failed: scope "ours" keeps to the ones OpenOrc\'s own threads opened, "any" takes every one. A task created in the project. A check you write, for anything a command can look up. Or a program, for a source that tells of things as they happen, such as new Slack messages: say in `what` what it watches for, and OpenOrc has another agent write the program in a thread of its own.',
  'A check is a shell command OpenOrc runs in the project folder every `everyMinutes`, with bash (cmd.exe on Windows). Each line it prints is one thing that happened and is acted on once, so print one line for each thing and nothing when there is nothing; a line printed again later is ignored. To tell things apart by an id and describe them in words, print the id, a tab, then the words. OpenOrc sets OPENORC_SINCE to the time the automation was turned on, in ISO 8601: ask only for what came after it, because a list cut short can later bring in an old item that would read as new. For example: `gh issue list --search "created:>=$OPENORC_SINCE" --json number,title --jq \'.[] | "\\(.number)\\t#\\(.number) \\(.title)"\'`. What is already there when the automation is turned on is only noted; it acts on what comes after. Run the command yourself first, with OPENORC_SINCE set to an earlier time, to see that it prints what you expect, and say in `what` what it looks for in plain words.',
  "`do` is up to four steps in order: start an agent with a prompt, review the pull request that opened or failed its checks and post the review on GitHub as the person's reviewer app, which they set up in Settings, move the task to a board column or a status, or create a task from what happened, which the steps after it then work on. An agent started for a task works where the task's work is.",
].join("\n\n");

export function registerAutomationTools(mcp: McpServer, tools: AutomationTools, runId: string): void {
  mcp.registerTool("automation_create", { description: DESCRIPTION, inputSchema: AutomationProposal.shape }, async (proposal) => ({
    content: [{ type: "text", text: JSON.stringify(await tools.create(runId, proposal)) }],
  }));
}

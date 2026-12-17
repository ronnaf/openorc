import { instructionFiles } from "@openorc/agents";
import { audit, Db } from "@openorc/db";
import type { AgentKind, RpcParams } from "@openorc/protocol";
import { conversationFolder, executionFolder } from "../services/conversation-folder.js";
import type { FileService } from "../services/files.js";
import { readInstructionFiles, saveInstructionFile } from "../services/instruction-files.js";
import { threadAndProject } from "./context.js";
import type { Handlers } from "./types.js";
type Dependencies = {
  db: Db;
  files: Pick<FileService, "save">;
  claudeEnvironment?: (id?: string) => NodeJS.ProcessEnv;
};

export function createInstructionsHandlers({ db, files, claudeEnvironment }: Dependencies): Pick<Handlers, "instructions.list" | "instructions.save"> {
  /** The files an agent reads in a folder; Claude's personal one where the account's CLI keeps it. */
  const read = (agent: AgentKind, folder: string, claudeAccountId: string | null | undefined) =>
    instructionFiles({ agent, folder, ...(agent === "claude" && claudeEnvironment ? { env: claudeEnvironment(claudeAccountId ?? "claude-cli") } : {}) });
  /** The thread's agent in the folder it works in; before a thread starts, the chosen agent in the folder it would start in. */
  const locations = async (of: RpcParams<"instructions.list">) => {
    if (of.threadId === null) return read(of.agent, (await conversationFolder(db, of.project)).project.rootPath, of.claudeAccountId);
    const { thread, project } = threadAndProject(db, of.threadId);
    return read(thread.agent, executionFolder({ thread, task: null }, project), thread.claudeAccountId);
  };
  return {
    "instructions.list": async (of) => readInstructionFiles(await locations(of)),
    "instructions.save": async (edit) => {
      // Only a file the agent reads is written, never a path the caller chose.
      const location = (await locations(edit)).find((candidate) => candidate.path === edit.path);
      if (!location) throw new Error("This file is not one of the conversation's instruction files.");
      const saved = await saveInstructionFile(files, location, edit.content, edit.version);
      const resource = edit.threadId === null ? { resourceType: "project", resourceId: edit.project.id } : { resourceType: "thread", resourceId: edit.threadId };
      audit.record(db, { actor: "user", action: "instructions.save", ...resource, metadata: { path: edit.path } });
      return saved;
    },
  };
}

import type { Run, RunState, Usage } from "@openorc/protocol";

/** A run as its row keeps it. */
export interface RunRow {
  claude_account_id: string | null;
  comment_turn_id: string | null;
  refine_id?: string | null;
  id: string;
  working_directory: string | null;
  task_id: string | null;
  thread_id: string | null;
  agent: Run["agent"];
  model: string | null;
  effort: string | null;
  fast_mode: number;
  mode: Run["mode"];
  permission_mode: Run["permissionMode"];
  external_session_id: string | null;
  state: RunState;
  started_at: number;
  ended_at: number | null;
  usage: string | null;
  result_text: string | null;
  error: string | null;
  orcling_id?: string | null;
}

export function runFromRow(r: RunRow): Run {
  return {
    claudeAccountId: r.claude_account_id,
    commentTurnId: r.comment_turn_id,
    refineId: r.refine_id ?? null,
    workingDirectory: r.working_directory,
    id: r.id,
    taskId: r.task_id,
    threadId: r.thread_id,
    agent: r.agent,
    model: r.model,
    effort: r.effort,
    fastMode: Boolean(r.fast_mode),
    mode: r.mode,
    permissionMode: r.permission_mode,
    externalSessionId: r.external_session_id,
    state: r.state,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    usage: r.usage ? (JSON.parse(r.usage) as Usage) : null,
    resultText: r.result_text,
    error: r.error,
    orclingId: r.orcling_id ?? null,
  };
}

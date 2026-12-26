export type TempFile = {
  source?: 'user' | 'agent';
  id: string;
  name: string;
  path: string;
  size: number;
  mime?: string;
  createdAt: string;
};

export type AskOption = { label: string; description?: string };

/** One question in an ask. No options + allowCustom means free text. */
export type AskQuestion = {
  id: string;
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  placeholder?: string;
};

/**
 * A pending question shown in the companion UI. `source` is "companion" for the
 * companion_ask_user tool, "tool" for another extension's question tool (e.g. pi-jar's
 * jar_ask), otherwise the relayed ctx.ui dialog kind.
 */
export type AskRequest = {
  requestId: string;
  source: "companion" | "tool" | "select" | "confirm" | "input";
  title?: string;
  questions: AskQuestion[];
  createdAt: string;
};

/** Answers keyed by question id; each value lists chosen option labels and/or custom text. */
export type AskAnswers = Record<string, string[]>;

export type UsageWindow = { usedPercent: number; resetsAt?: string };
export type ProviderUsage = {
  provider: string;
  source?: string;
  updatedAt: string;
  weekly?: UsageWindow;
  fiveHour?: UsageWindow;
  /** Observed consumption in this shared Pi session, not account quota utilization. */
  sessionTokens?: number;
  sessionCost?: number;
  /** Native consumption freshness, independent of the account quota report. */
  sessionUpdatedAt?: string;
};
export type SessionTelemetry = {
  context?: { tokens?: number; window?: number; percent?: number; source?: string };
  cost?: { amount: number; currency?: string; source?: string };
  providers?: ProviderUsage[];
  /** Session consumption that names no provider, such as compaction summaries. */
  unattributed?: { tokens?: number; cost?: number };
};

export type TerminalPopup = { id: string; lines: string[]; width: number };

export type BackgroundWorkItem = {
  id: string; name: string; state?: string; startedAt?: number; endedAt?: number; output?: string;
  /** Shell jobs. */
  exitCode?: number;
  /** Subagents: what they are, what they do right now, how they failed and the files they edited. */
  role?: string; model?: string; activity?: string; error?: string; changed?: string[];
};
export type BackgroundWork = { shells: BackgroundWorkItem[]; agents: BackgroundWorkItem[] };

export type SessionTask = { id: string; title: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string; details?: string; parentId?: string };

export type DeliverAs = 'steer' | 'followUp';

/**
 * `dispatched`: handed to Pi, not yet confirmed. `queued`: waiting in Pi's native queue.
 * `observed`: Pi took the message. `unconfirmed`: the outcome cannot be known.
 */
export type SubmissionStatus = 'dispatched' | 'queued' | 'observed' | 'rejected' | 'cancelled' | 'unconfirmed';

export type Submission = {
  id: string;
  text: string;
  deliverAs: DeliverAs;
  status: SubmissionStatus;
  message?: string;
  createdAt: string;
  updatedAt: string;
};

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type SessionModel = {
  id: string;
  provider: string;
  name: string;
  /** Pi's note for lists, such as "preset". */
  label?: string;
  /** Lower sorts first. */
  rank?: number;
  /** In the preferred subset chosen with /scoped-models. */
  scoped?: boolean;
  /** Thinking levels this model accepts. */
  efforts?: ThinkingLevel[];
};

export type SessionSnapshot = {
  submissions?: Submission[];
  tasks?: SessionTask[];
  backgroundWork?: BackgroundWork;
  popups?: TerminalPopup[];
  id: string;
  name?: string | null;
  cwd: string;
  pid: number;
  shortTitle: string;
  status: "active" | "idle" | "stopped";
  mainModel?: string | null;
  mainModelProvider?: string | null;
  availableModels?: SessionModel[];
  effort?: string | null;
  telemetry?: SessionTelemetry;
  remoteEnabled: boolean;
  commands?: { name: string; description?: string; source: 'native' | 'extension' | 'prompt' | 'skill' }[];
  compacting?: boolean;
  /** Why the running compaction started, when Pi says. */
  compaction?: { reason?: 'manual' | 'threshold' | 'overflow'; willRetry?: boolean } | null;
  connectedAt: string;
  /** Questions waiting for an answer. Kept in the snapshot so late-joining browsers see them. */
  asks: AskRequest[];
};

export type GitWorktree = { path: string; branch: string; changedFiles: number | null; stagedFiles: number | null; unstagedFiles: number | null; error?: string };
export type ChangedEntry = {
  path: string;
  untracked: boolean;
  /** Content withheld: `confirm` can be requested for this file, `blocked` cannot. */
  omitted?: 'blocked' | 'confirm';
  /** `session`: this session recorded editing the file; its changes may still include yours. */
  attribution?: 'session' | 'unknown';
};

/** What commits on the branch are compared with, or why they cannot be compared. */
export type GitBaseline =
  | { ref: string; base: string; ahead: number; commits: { oid: string; subject: string }[] }
  | { missing: string };
export type GitChanges = { scope?: 'session'; diff: string; files: ChangedEntry[]; worktree: string; branch: string; worktrees: GitWorktree[]; warnings: string[]; head?: string; revision?: string; baseline?: GitBaseline; stale?: boolean; committed?: boolean };

export type BrowserCommand =
  | { type: "popup_input"; popupId: string; data: string }
  | { type: "popup_close"; popupId: string }
  | { type: "prompt"; text: string }
  | { type: "steer"; text: string }
  | { type: "abort" }
  | { type: "compact"; instructions?: string }
  | { type: "reload" }
  | { type: "model_select"; modelId: string }
  | { type: "effort_select"; level: ThinkingLevel }
  | { type: "quota_refresh"; requestId: string }
  | { type: "plan"; text?: string }
  | { type: "git_diff"; staged?: boolean; worktree?: string; requestId?: string; scope?: "session" | "worktree"; reveal?: string; committed?: boolean; supersedes?: string }
  | { type: "ask_answer"; requestId: string; answers: AskAnswers }
  | { type: "ask_cancel"; requestId: string };

export type ToolImage = { name: string; mime: string; data: string };

export type BridgeMessage =
  | { type: "register"; session: SessionSnapshot }
  | { type: "session.update"; session: Partial<SessionSnapshot> }
  | { type: "event"; event: string; payload: unknown }
  | ({ type: "git.diff"; staged: boolean; diff: string; error?: string; requestId?: string } & Partial<Omit<GitChanges, 'diff'>>)
  | { type: "file.delete"; requestId: string; fileId: string }
  /** The daemon stores these as session files; only their ids reach the activity feed. */
  | { type: "tool.images"; toolCallId: string; images: ToolImage[] }
  | { type: "error"; message: string };

export type ServerMessage =
  | { type: "command"; command: BrowserCommand; requestId?: string }
  | { type: "temp.files"; files: TempFile[] }
  | { type: "file.delete.result"; requestId: string; ok: boolean; error?: string }
  | { type: "ping" };

export type SessionStatus = 'active' | 'idle' | 'reconnecting' | 'stopped';

export type AutomationAction =
  | { type: 'command'; command: string; args: string[]; cwd?: string; timeoutSeconds?: number }
  | { type: 'pi'; prompt: string; cwd: string; timeoutSeconds?: number };

export type AutomationDraft = {
  name: string;
  enabled: boolean;
  preconditions: AutomationAction[];
  actions: AutomationAction[];
  postActions: AutomationAction[];
  schedule: string | null;
  timezone?: string;
  historyLimit?: number;
  maxRetries?: number;
  retryIntervalSeconds?: number;
};
export type Automation = AutomationDraft & { id: string; createdAt: number; updatedAt: number; nextRunAt?: number | null };
export type AutomationRun = {
  id: string;
  automationId: string;
  startedAt: number;
  finishedAt: number | null;
  status: 'running' | 'succeeded' | 'failed' | 'stopped' | 'skipped';
  result: string;
  sessionId?: string;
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

export type Diff = {
  staged: boolean;
  text: string;
  at: number;
  error?: string;
  scope?: 'session';
  files?: ChangedEntry[];
  worktree?: string;
  branch?: string;
  worktrees?: GitWorktree[];
  warnings?: string[];
  loading?: boolean;
  head?: string;
  baseline?: GitBaseline;
  /** Fingerprint of HEAD, index and files when this part was read. */
  revision?: string;
  stale?: boolean;
  committed?: boolean;
  previousBranch?: string;
};

export type GitBaseline =
  | { ref: string; base: string; ahead: number; commits: { oid: string; subject: string }[] }
  | { missing: string };

export type UsageWindow = { usedPercent: number; resetsAt?: string };

/** Provider account limits, reported by any compatible extension. */
export type ProviderUsage = {
  provider: string;
  source?: string;
  updatedAt: string;
  weekly?: UsageWindow;
  fiveHour?: UsageWindow;
  sessionTokens?: number;
  sessionCost?: number;
  sessionUpdatedAt?: string;
  /** Daemon-owned cumulative deltas for the UTC calendar week beginning Monday. */
  weeklyUsage?: { startsAt: string; tokens?: number; cost?: number };
};

export type SessionTelemetry = {
  context?: { tokens?: number; window?: number; percent?: number; source?: string };
  cost?: { amount: number; currency?: string; source?: string };
  providers?: ProviderUsage[];
  unattributed?: { tokens?: number; cost?: number };
};

export type TerminalPopup = { id: string; lines: string[]; width: number };

export type SessionModel = { id: string; provider: string; name: string; label?: string; rank?: number; scoped?: boolean; efforts?: string[] };
export type BackgroundWorkItem = {
  id: string; name: string; state?: string; startedAt?: number; endedAt?: number; output?: string;
  exitCode?: number;
  role?: string; model?: string; activity?: string; error?: string; changed?: string[];
};

export type SessionTask = { id: string; title: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string; details?: string; parentId?: string };

export type Session = {
  tasks?: SessionTask[];
  backgroundWork?: { shells: BackgroundWorkItem[]; agents: BackgroundWorkItem[] };
  popups?: TerminalPopup[];
  id: string;
  name?: string | null;
  shortTitle: string;
  cwd: string;
  pid: number;
  status: SessionStatus;
  mainModel?: string | null;
  mainModelProvider?: string | null;
  availableModels?: SessionModel[];
  effort?: string | null;
  telemetry?: SessionTelemetry;
  remoteEnabled: boolean;
  compacting?: boolean;
  compaction?: { reason?: 'manual' | 'threshold' | 'overflow'; willRetry?: boolean } | null;
  commands?: { name: string; description?: string; source: 'native' | 'extension' | 'prompt' | 'skill' }[];
  readOnly?: boolean;
  automationId?: string;
  automationRunId?: string;
  connectedAt: string;
  /** Questions waiting for an answer (mirrors src/protocol.ts AskRequest). */
  asks?: AskRequest[];
};

export type AskOption = { label: string; description?: string };

export type AskQuestion = {
  id: string;
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  placeholder?: string;
};

export type AskRequest = {
  requestId: string;
  /** "companion" for Pi's companion_ask_user tool; otherwise a relayed extension dialog. */
  source: 'companion' | 'tool' | 'select' | 'confirm' | 'input';
  title?: string;
  questions: AskQuestion[];
  createdAt: string;
};

export type AskAnswers = Record<string, string[]>;

export type TempFile = {
  source?: 'user' | 'agent';
  id: string;
  name: string;
  path: string;
  size: number;
  /** MIME type the daemon accepted the upload as. */
  mime?: string;
  createdAt: number | string;
};

export type PairedDevice = {
  id: string;
  name: string;
  pairedAt: number;
  lastSeen: number;
  /** Browser user agent recorded at pairing. */
  userAgent?: string;
  connected: boolean;
  connections: number;
};

export type Pairing = {
  code: string;
  url: string;
  qrSvg: string;
  expiresAt: number;
};

export type Settings = {
  publicUrl: string;
  pairingTtlMinutes: number;
  maxUploadMb: number;
  /** MIME allowlist for uploads (`image/*`, `application/pdf`); empty allows everything. */
  allowedUploadTypes: string[];
  /** Lets devices fetch files and open localhost servers the agent mentioned, after a prompt. */
  bridgeEnabled: boolean;
};

export type SettingsResponse = {
  settings: Settings;
  effective: { publicUrl: string; publicUrlFromEnv: boolean };
  limits: { maxUploadMb: number };
  about: { version: string; adminUrl: string; deviceUrl: string; dataDir: string; tempDir: string };
};

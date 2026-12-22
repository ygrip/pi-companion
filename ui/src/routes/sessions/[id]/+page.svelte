<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { page } from '$app/state';
  import { beforeNavigate } from '$app/navigation';
  import ArtifactPreview from '#lib/ArtifactPreview.svelte';
  import BridgePreview from '#lib/BridgePreview.svelte';
  import LocalLinks from '#lib/LocalLinks.svelte';
  import PendingMessages from '#lib/PendingMessages.svelte';
  import { restoreToDraft, type PendingMessage } from '#lib/outbox.ts';
  import { localLinks } from '#lib/local-links.ts';
  import { previewLinks } from '#lib/artifact-links.ts';
  import { isBridgeTarget, type PreviewTarget } from '#lib/artifact-preview.ts';
  import AskSheet from '#lib/AskSheet.svelte';
  import TerminalPopup from '#lib/TerminalPopup.svelte';
  import { matchingSlashCommands, slashToken } from '#lib/slash-commands.ts';
  import AutomatedSessionBadge from '#lib/AutomatedSessionBadge.svelte';
  import Icon from '#lib/Icon.svelte';
  import ArchiveSession from '#lib/ArchiveSession.svelte';
  import { companion } from '#lib/companion.svelte.ts';
  import { elapsedTime, formatBytes, prettyPath, relativeTime, sessionTitle, statusLabel } from '#lib/format.ts';
  import { contextUsage, estimatedCost } from '#lib/usage.ts';
  import { prettify, renderMarkdown } from '#lib/markdown.ts';
  import { errorMessage, toasts } from '#lib/toast.svelte.ts';
  import type { ActivityEntry } from '#lib/activity.ts';
  import { fileReplacements, groupActivity, isFileChange, durationLabel, type ActivityRow } from '#lib/session-activity.ts';
  import { isShellTool, shellLabel } from '#lib/shell-activity.ts';
  import type { TempFile } from '#lib/types.ts';
  import { attachmentPrompt, canPreviewAttachment, validateAttachment } from '#lib/attachments.ts';
  import { filterChangedFiles, numberDiffLines, replacementDiff, splitChangedFiles } from '#lib/diff.ts';

  /** A tool entry's body is its arguments, then "\n→ " and the result once it finishes. */
  function toolParts(entry: ActivityEntry) {
    const split = entry.body.indexOf('\n→ ');
    if (split >= 0) return { args: entry.body.slice(0, split), result: entry.body.slice(split + 3) };
    return entry.toolCallId ? { args: entry.body, result: '' } : { args: '', result: entry.body };
  }

  type ToolSummary =
    | { kind: 'command'; command: string }
    | { kind: 'file'; path: string; range: string; replacements: ReturnType<typeof fileReplacements> }
    | { kind: 'search'; pattern: string; path: string }
    | { kind: 'questions'; questions: string[] }
    | { kind: 'values'; values: { key: string; value: string }[] };

  function inputFor(entry: ActivityEntry, args: string): Record<string, unknown> {
    if (entry.input) return entry.input;
    try {
      const parsed: unknown = JSON.parse(args);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  function textValue(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value == null) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  function fallbackCommand(args: string): string {
    const match = args.match(/["']?command["']?\s*:\s*"((?:\\.|[^"\\])*)/);
    if (match) {
      try {
        return JSON.parse(`"${match[1]}"`);
      } catch {
        return match[1];
      }
    }
    return args.replace(/[{}"]/g, '').replace(/\s+/g, ' ').trim();
  }

  function toolSummary(entry: ActivityEntry, args: string): ToolSummary {
    const input = inputFor(entry, args);
    const tool = entry.title.toLowerCase();
    const first = (...keys: string[]) => keys.map((key) => input[key]).find((value) => value != null);
    if (isShellTool(tool)) {
      return { kind: 'command', command: textValue(first('command', 'cmd') ?? fallbackCommand(args)).trim() };
    }
    if (/^(read|write|edit)$/.test(tool)) {
      const lineRange = first('line_range', 'lineRange', 'lines');
      const offset = first('offset');
      const limit = first('limit', 'length', 'num_lines', 'numLines');
      const rangeParts = lineRange != null ? [`lines ${textValue(lineRange)}`] : offset != null ? [`offset ${textValue(offset)}`] : [];
      if (limit != null) rangeParts.push(`limit ${textValue(limit)}`);
      const range = rangeParts.join(' · ');
      return {
        kind: 'file',
        path: textValue(first('path', 'file_path', 'filePath') ?? 'unknown path'),
        range,
        replacements: fileReplacements(input)
      };
    }
    if (/^(grep|find|ls|glob)$/.test(tool)) {
      return {
        kind: 'search',
        pattern: textValue(first('pattern', 'query', 'name') ?? ''),
        path: textValue(first('path', 'file_path', 'directory', 'cwd') ?? '')
      };
    }
    if (/^(companion_ask_user|jar_ask)$/.test(tool)) {
      const raw = first('questions', 'question', 'prompt');
      const label = (item: unknown) =>
        item && typeof item === 'object' && 'question' in item ? textValue(item.question) : textValue(item);
      const questions = Array.isArray(raw) ? raw.map(label) : raw == null ? [] : [label(raw)];
      return { kind: 'questions', questions };
    }
    const values = Object.entries(input).slice(0, 8).map(([key, value]) => ({
      key,
      value: textValue(value).replace(/\s+/g, ' ').slice(0, 120)
    }));
    if (!values.length && args.trim()) {
      return { kind: 'values', values: [{ key: 'arguments', value: args.replace(/[{}"]/g, '').replace(/\s+/g, ' ').slice(0, 160) }] };
    }
    return { kind: 'values', values };
  }

  const lineCount = (text: string) => text.split('\n').length;

  /** "Thought for 12s" once reasoning ends; the next feed entry marks when it stopped. */
  function thoughtLabel(entry: ActivityEntry, next?: ActivityEntry) {
    const seconds = next ? Math.round((next.at - entry.at) / 1000) : 0;
    if (seconds < 1) return 'Thought';
    if (seconds < 60) return `Thought for ${seconds}s`;
    return `Thought for ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  }

  type Tab = 'activity' | 'files' | 'changes';

  const id = $derived(page.params.id ?? '');
  const session = $derived(companion.session(id));
  const ended = $derived(session?.status === 'stopped');
  const reconnecting = $derived(session?.status === 'reconnecting');
  const backgroundShells = $derived(session?.backgroundWork?.shells ?? []);
  const backgroundAgents = $derived(session?.backgroundWork?.agents ?? []);
  const backgroundItems = $derived([
    ...backgroundShells.map(item => ({ ...item, kind: 'Shell' as const, icon: 'activity' as const })),
    ...backgroundAgents.map(item => ({ ...item, kind: 'Subagent' as const, icon: 'brain' as const }))
  ]);
  const isBackgroundActive = (item: { state?: string }) => item.state === undefined || ['running', 'working', 'queued'].includes(item.state);
  const activeBackgroundItems = $derived(backgroundItems.filter(isBackgroundActive));
  const stoppedBackgroundItems = $derived(backgroundItems.filter(item => !isBackgroundActive(item)));
  const tasks = $derived(session?.tasks ?? []);
  const taskParents = $derived(new Set(tasks.flatMap(task => task.parentId ? [task.parentId] : [])));
  const taskLeaves = $derived(tasks.filter(task => !taskParents.has(task.id)));
  const completedTasks = $derived(taskLeaves.filter(task => task.status === 'completed').length);
  const taskLabels = { pending: 'Pending', in_progress: 'In progress', completed: 'Done' } as const;
  const readOnly = $derived(Boolean(session?.readOnly || session?.automationId));
  const feed = $derived(companion.activity[id] ?? []);
  const activityGroups = $derived(groupActivity(feed));
  let changeDialog = $state<HTMLDialogElement | null>(null);
  let changeEntry = $state<ActivityEntry | null>(null);
  const changeParts = $derived(changeEntry ? toolParts(changeEntry) : null);
  const changeSummary = $derived(changeEntry && changeParts ? toolSummary(changeEntry, changeParts.args) : null);
  async function openFileChange(entry: ActivityEntry) {
    const targetSession = id;
    changeEntry = entry;
    await tick();
    if (id === targetSession && !changeDialog?.open) changeDialog?.showModal();
  }
  function fileAction(entry: ActivityEntry) {
    const write = entry.title.toLowerCase() === 'write';
    if (entry.status === 'error') return write ? 'Write failed' : 'Edit failed';
    if (entry.status === 'running') return write ? 'Writing file' : 'Editing file';
    return write ? 'Wrote file' : 'Edited file';
  }
  /** Uploads use HTTP, not the live socket; only a deliberate disconnect/revocation blocks them. */
  const uploadBlocked = $derived(companion.connection === 'disconnected' || companion.connection === 'revoked');
  const asks = $derived(companion.asks[id] ?? []);
  const files = $derived(companion.files[id] ?? []);
  const serverLinks = $derived(localLinks(feed));
  const pendingMessages = $derived(companion.outbox.filter(item => item.sessionId === id));
  let preview = $state<PreviewTarget | null>(null);
  const showPreview = (target: PreviewTarget) => { preview = target; };
  const previewError = (message: string) => toasts.show(message, 'error', 7000);
  async function previewFileList() {
    const sessionId = id;
    await companion.refreshFiles(sessionId);
    return companion.files[sessionId] ?? [];
  }
  beforeNavigate(() => { preview = null; });
  let fileFilter = $state('');
  let fileSource = $state<'all' | 'agent' | 'user'>('all');
  const filteredFiles = $derived(files.filter(file => (fileSource === 'all' || file.source === fileSource)
    && file.name.toLocaleLowerCase().includes(fileFilter.trim().toLocaleLowerCase())));
  const diff = $derived(companion.diffs[id]);

  let tab = $state<Tab>('activity');
  let prompt = $state('');
  let slashIndex = $state(0);
  let slashDismissed = $state(false);
  const slashMatches = $derived.by(() => !readOnly && !ended && mode === 'auto' && !slashDismissed ? matchingSlashCommands(prompt, session?.commands ?? []) : []);
  const chosenCommand = $derived((session?.commands ?? []).find(command => '/' + command.name === slashToken(prompt)?.token));
  const activeSlashIndex = $derived(Math.min(slashIndex, Math.max(0, slashMatches.length - 1)));
  function chooseSlash(name: string) {
    if (name === 'model') { showModelPicker(true); return; }
    prompt = '/' + name + ' ';
    slashDismissed = false;
    void tick().then(() => { promptEl?.focus(); autosize(); });
  }
  let steer = $state(false);
  let mode = $state<'auto' | 'plan'>('auto');
  let menuEl = $state<HTMLDetailsElement | null>(null);
  let staged = $state(false);
  let diffScope = $state<'session' | 'worktree'>('session');
  let reviewWorktree = $state<string | undefined>();
  let submitting = $state(false);
  let compactRequest = $state(false);
  let modelDialog = $state<HTMLDialogElement | null>(null);
  let modelFilter = $state('');
  let changingModel = $state(false);
  const modelSupported = $derived(session?.commands?.some(command => command.name === 'model' && command.source === 'native'));
  const canChangeModel = $derived(modelSupported && !readOnly && !ended && !reconnecting && !session?.compacting && !changingModel && session?.status === 'idle' && companion.connection === 'online');
  const shownModels = $derived((session?.availableModels ?? []).filter(model => `${model.provider}/${model.id} ${model.name}`.toLowerCase().includes(modelFilter.trim().toLowerCase())));
  function showModelPicker(fromComposer = false) {
    if (!modelSupported) return;
    menuEl?.removeAttribute('open');
    modelFilter = '';
    modelDialog?.showModal();
    modelDialog?.querySelector('input')?.focus();
    if (fromComposer) {
      prompt = '';
      void tick().then(autosize);
    }
  }
  async function changeModel(modelId: string, fromComposer = false) {
    if (!canChangeModel) {
      toasts.show('Pi must be connected and idle to change models.', 'error');
      return;
    }
    const target = id;
    const sentPrompt = prompt;
    changingModel = true;
    try {
      const result = await companion.submitCommand(target, { type: 'model_select', modelId });
      if (id !== target || disposed) return;
      if (result.status !== 'accepted') {
        toasts.show(result.message ?? 'Could not confirm the model change.', 'error');
        return;
      }
      modelDialog?.close();
      if (fromComposer && prompt === sentPrompt) {
        prompt = '';
        void tick().then(autosize);
      }
      toasts.show(result.message ?? 'Model changed.', 'success');
    } finally { if (target === id) changingModel = false; }
  }
  const canCompact = $derived(!readOnly && !ended && !reconnecting && !compactRequest && !session?.compacting
    && session?.status === 'idle' && companion.connection === 'online'
    && session.commands?.some(command => command.name === 'compact' && command.source === 'native'));
  async function compactSession() {
    menuEl?.removeAttribute('open');
    if (!canCompact) return;
    const target = id;
    compactRequest = true;
    try {
      const result = await companion.submitCommand(target, { type: 'compact' });
      if (target !== id || disposed) return;
      if (result.status !== 'accepted') toasts.show(result.message ?? 'Could not confirm compaction. Check Activity.', 'error');
      else selectTab('activity');
    } finally { if (target === id) compactRequest = false; }
  }
  function showSlashPicker() {
    if (prompt.trim() && !/^\s*\/[^\s]*$/.test(prompt)) return;
    mode = 'auto';
    prompt = prompt.trim() || '/';
    slashDismissed = false;
    slashIndex = 0;
    void tick().then(() => { promptEl?.focus(); autosize(); });
  }
  let infoDialog = $state<HTMLDialogElement | null>(null);
  let infoTrigger = $state<HTMLButtonElement | null>(null);
  let askOpen = $state(false);
  let backgroundDialog = $state<HTMLDialogElement | null>(null);
  let backgroundDetailDialog = $state<HTMLDialogElement | null>(null);
  let backgroundOpen = $state(false);
  let backgroundNow = $state(Date.now());
  let backgroundTab = $state<'active' | 'stopped'>('active');
  const shownBackgroundItems = $derived(backgroundTab === 'active' ? activeBackgroundItems : stoppedBackgroundItems);
  let selectedBackgroundKey = $state<{ kind: 'Shell' | 'Subagent'; id: string } | null>(null);
  const selectedBackgroundItem = $derived(backgroundItems.find(item => item.kind === selectedBackgroundKey?.kind && item.id === selectedBackgroundKey?.id));
  $effect(() => {
    if (companion.connection !== 'online') return;
    backgroundNow = Date.now();
    if (!backgroundOpen) return;
    const timer = setInterval(() => { backgroundNow = Date.now(); }, 1000);
    return () => clearInterval(timer);
  });
  let taskDialog = $state<HTMLDialogElement | null>(null);
  function openBackground() {
    menuEl?.removeAttribute('open');
    backgroundOpen = true;
    backgroundDialog?.showModal();
  }
  async function openBackgroundDetail(item: NonNullable<typeof selectedBackgroundItem>) {
    selectedBackgroundKey = { kind: item.kind, id: item.id };
    await tick();
    if (backgroundDialog?.open && selectedBackgroundItem && !backgroundDetailDialog?.open) backgroundDetailDialog?.showModal();
  }
  function closeBackground() {
    backgroundDetailDialog?.close();
    backgroundOpen = false;
    selectedBackgroundKey = null;
    focusSessionMenu();
  }
  function openTasks() {
    menuEl?.removeAttribute('open');
    taskDialog?.showModal();
  }
  function focusSessionMenu() { menuEl?.querySelector<HTMLElement>('summary')?.focus(); }
  const backgroundStatus = (item: { id: string; state?: string }, fallback: string) => item.state ?? fallback;
  const backgroundPreview = (output?: string) => output?.split(/\r?\n/).find(line => line.trim() && !/^(stdout|stderr):\s*$/i.test(line.trim()))?.trim();
  type DraftAttachment = { key: number; sessionId: string; file: File; preview: string; previewUnavailable?: boolean; status: 'uploading' | 'ready' | 'error'; error: string; uploaded?: TempFile };
  let attachmentKey = 0;
  let draftGeneration = 0;
  let disposed = false;
  let attachments = $state<DraftAttachment[]>([]);
  const uploading = $derived(attachments.filter((attachment) => attachment.status === 'uploading').length);
  const invalidAttachments = $derived(attachments.some((attachment) => attachment.status === 'error'));
  let diffFilter = $state('');
  let selectedDiffPath = $state('');
  const changedFiles = $derived(splitChangedFiles(diff?.text ?? '', diff?.files));
  const shownChangedFiles = $derived(filterChangedFiles(changedFiles, diffFilter));
  const selectedDiffFile = $derived(shownChangedFiles.find(file => file.path === selectedDiffPath) ?? shownChangedFiles[0]);
  const selectedDiffIndex = $derived(shownChangedFiles.findIndex(file => file === selectedDiffFile));

  function releasePreviews(items = attachments) {
    for (const item of items) if (item.preview) URL.revokeObjectURL(item.preview);
  }
  onDestroy(() => { disposed = true; releasePreviews(); });

  function updateAttachment(key: number, patch: Partial<DraftAttachment>) {
    attachments = attachments.map((item) => item.key === key ? { ...item, ...patch } : item);
  }

  function markPreviewUnavailable(key: number) {
    const item = attachments.find((attachment) => attachment.key === key);
    if (!item?.preview) return;
    URL.revokeObjectURL(item.preview);
    updateAttachment(key, { preview: '', previewUnavailable: true });
  }

  function detachAttachment(key: number) {
    const item = attachments.find((attachment) => attachment.key === key);
    if (!item || item.status === 'uploading') return;
    releasePreviews([item]);
    attachments = attachments.filter((attachment) => attachment.key !== key);
  }
  let dragging = $state(false);
  let follow = $state(true);
  let unseen = $state(0);
  let feedEl = $state<HTMLDivElement | null>(null);
  let fileInput = $state<HTMLInputElement | null>(null);
  let promptEl = $state<HTMLTextAreaElement | null>(null);

  // Reset per-session UI state when navigating between sessions.
  let lastId = '';
  $effect(() => {
    if (id === lastId) return;
    lastId = id;
    tab = 'activity';
    prompt = '';
    mode = 'auto';
    steer = false;
    releasePreviews();
    attachments = [];
    draftGeneration += 1;
    fileSource = 'all';
    fileFilter = '';
    diffFilter = '';
    staged = false;
    diffScope = 'session';
    reviewWorktree = undefined;
    selectedDiffPath = '';
    submitting = false;
    compactRequest = false;
    changingModel = false;
    modelDialog?.close();
    backgroundDetailDialog?.close();
    backgroundDialog?.close();
    changeDialog?.close();
    taskDialog?.close();
    infoDialog?.close();
    follow = true;
    unseen = 0;
    if (session && !ended && !readOnly) void companion.refreshFiles(id).catch(() => {});
    void companion.loadActivity(id).catch(() => {});
  });

  // A real end/unshare invalidates uploads; an ordinary outage preserves drafts.
  $effect(() => {
    if (!ended && (session || companion.connection !== 'online')) return;
    if (!attachments.length) return;
    releasePreviews();
    attachments = [];
    draftGeneration += 1;
    toasts.show('Session ended or is no longer shared. Draft attachments were cleared; message text was kept.', 'info');
  });

  // Follow the newest activity unless the reader scrolled up.
  let lastLength = 0;
  $effect(() => {
    const length = feed.length + (feed.at(-1)?.body.length ?? 0);
    if (length === lastLength) return;
    lastLength = length;
    if (follow) void tick().then(pin);
    else unseen += 1;
  });

  // Layout changes (an ask card appearing, the composer growing, rotation) shrink the
  // feed; keep it pinned to the newest entry while following.
  $effect(() => {
    const element = feedEl;
    const hasEntries = feed.length > 0; // re-observe once the list replaces the empty state
    if (!element || !hasEntries) return;
    const observer = new ResizeObserver(() => {
      if (follow) pin();
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  });

  // Scroll events arrive a frame late. One caused by our own pinning can land after the
  // layout changed again, so it must not be mistaken for the reader scrolling up.
  let pinnedTop = -1;

  function pin() {
    if (!feedEl) return;
    feedEl.scrollTop = feedEl.scrollHeight;
    pinnedTop = feedEl.scrollTop;
  }

  function onFeedScroll() {
    if (!feedEl) return;
    if (feedEl.scrollTop === pinnedTop) return;
    pinnedTop = -1;
    follow = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 48;
    if (follow) unseen = 0;
  }

  function jumpToLatest() {
    follow = true;
    unseen = 0;
    pin();
  }

  function selectTab(next: Tab) {
    if (readOnly && next !== 'activity') return;
    if (menuEl) menuEl.open = false;
    tab = next;
    if (next === 'files') void companion.refreshFiles(id).catch(() => {});
  }

  // Re-request the patch when a workspace or session reconnects while review is open.
  $effect(() => {
    if (tab !== 'changes' || readOnly || ended || reconnecting || companion.connection !== 'online') return;
    untrack(() => { if (session) loadDiff(); });
  });

  function menuKey(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !menuEl?.open) return;
    event.preventDefault();
    menuEl.open = false;
    menuEl.querySelector('summary')?.focus();
  }

  function closeMenuOutside(event: PointerEvent) {
    if (menuEl?.open && !menuEl.contains(event.target as Node | null)) menuEl.open = false;
  }

  // Reflow an existing draft on rotation or when returning from an accessory panel.
  $effect(() => {
    const element = promptEl;
    if (!element) return;
    let width = -1;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      autosize();
    });
    observer.observe(element);
    autosize();
    return () => observer.disconnect();
  });

  async function submit() {
    const slash = slashToken(prompt);
    if (mode === 'auto' && slash?.token.toLowerCase() === '/model' && modelSupported && !readOnly && !ended) {
      const modelId = slash.rest.trim();
      if (modelId) await changeModel(modelId, true);
      else showModelPicker(true);
      return;
    }
    const uploaded = attachments.flatMap(attachment => attachment.status === 'ready' && attachment.uploaded ? [attachment.uploaded] : []);
    const text = attachmentPrompt(prompt, uploaded);
    if (submitting || readOnly || ended || reconnecting || session?.compacting || uploading || invalidAttachments || (mode === 'auto' && !text)) return;
    const target = id;
    const sentPrompt = prompt;
    const keys = new Set(attachments.map(attachment => attachment.key));
    if (mode !== 'plan') {
      let deliverAs: 'steer' | 'followUp' = 'followUp';
      if (steer && session?.status === 'active') deliverAs = 'steer';
      if (!companion.sendMessage(target, text, deliverAs)) {
        toasts.show('Not connected. Your draft is still here.', 'error');
        return;
      }
      clearSentDraft(sentPrompt, keys);
      return;
    }
    const command = { type: 'plan', text };
    submitting = true;
    try {
      const result = await companion.submitCommand(target, command);
      if (id !== target || disposed) return;
      if (result.status !== 'accepted') {
        const fallback = result.status === 'unknown' ? 'Pi did not confirm receipt. Your draft is still here. Check Activity before retrying.' : 'Pi could not accept the request. Your draft is still here.';
        toasts.show(result.message ?? fallback, 'error');
        return;
      }
      toasts.show('Plan command sent to Pi.', 'success');
      clearSentDraft(sentPrompt, keys);
    } finally { if (id === target) submitting = false; }
  }

  function clearSentDraft(sentPrompt: string, attachmentKeys: Set<number>) {
    if (prompt === sentPrompt) prompt = '';
    releasePreviews(attachments.filter(attachment => attachmentKeys.has(attachment.key)));
    attachments = attachments.filter(attachment => !attachmentKeys.has(attachment.key));
    steer = false;
    follow = true;
    tab = 'activity';
    void tick().then(autosize);
  }

  function editAgain(item: PendingMessage) {
    prompt = restoreToDraft(prompt, item.text);
    companion.dismissMessage(item.id);
    void tick().then(() => { promptEl?.focus(); autosize(); });
  }

  function onComposerKey(event: KeyboardEvent) {
    if (slashMatches.length && !event.isComposing) {
      if (event.key === 'Escape') { event.preventDefault(); slashDismissed = true; return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        slashIndex = (activeSlashIndex + (event.key === 'ArrowDown' ? 1 : -1) + slashMatches.length) % slashMatches.length;
        document.getElementById('slash-option-' + slashIndex)?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault(); chooseSlash(slashMatches[activeSlashIndex].name); return;
      }
    }
    // Desktop: Enter sends, Shift+Enter adds a line. Touch keyboards keep Enter as newline.
    const touch = matchMedia('(pointer: coarse)').matches;
    if (event.key === 'Enter' && !event.isComposing && ((!touch && !event.shiftKey) || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  }

  function autosize() {
    if (!promptEl) return;
    promptEl.style.height = 'auto';
    promptEl.style.height = Math.min(promptEl.scrollHeight, Math.max(80, Math.min(180, innerHeight * 0.24))) + 'px';
  }

  function loadDiff(nextStaged = staged, worktree = reviewWorktree ?? diff?.worktree, scope = diffScope) {
    if (readOnly || ended || reconnecting) return;
    if (reviewWorktree !== worktree) selectedDiffPath = '';
    staged = nextStaged;
    reviewWorktree = worktree;
    diffScope = scope;
    if (!companion.requestDiff(id, nextStaged, worktree, scope)) toasts.show('Not connected.', 'error');
  }

  async function uploadFiles(list: FileList | File[] | null | undefined) {
    if (!list || readOnly || ended || reconnecting) return;
    const targetSession = id;
    const generation = draftGeneration;
    const picker = fileInput;
    const items: DraftAttachment[] = Array.from(list).map((file) => ({ key: ++attachmentKey, sessionId: targetSession, file, preview: '', status: 'uploading', error: '' }));
    attachments = [...attachments, ...items];
    let policyError = '';
    try { await companion.refreshUploadPolicy(); }
    catch (error) { policyError = errorMessage(error); }
    for (const item of items) {
      if (disposed || id !== targetSession || generation !== draftGeneration) continue;
      // Uploads are plain HTTP and do not need the live socket. On phones the file picker
      // backgrounds the page, so the socket is often still reconnecting when the picker
      // returns; only a deliberate disconnect or revoked access blocks attaching.
      const error = policyError || validateAttachment(item.file, companion.uploadPolicy) || (uploadBlocked ? 'Reconnect to your workspace before attaching files.' : '');
      if (error) { updateAttachment(item.key, { status: 'error', error }); continue; }
      try {
        if (canPreviewAttachment(item.file)) updateAttachment(item.key, { preview: URL.createObjectURL(item.file) });
        if (canPreviewAttachment(item.file) && typeof createImageBitmap === 'function') {
          try { const bitmap = await createImageBitmap(item.file); bitmap.close(); }
          catch { throw new Error('This image could not be read. Choose a valid image file and try again.'); }
        }
        if (disposed || id !== targetSession || generation !== draftGeneration) continue;
        const uploaded = await companion.upload(targetSession, item.file);
        if (!disposed && id === targetSession && generation === draftGeneration) updateAttachment(item.key, { status: 'ready', uploaded });
      } catch (error) {
        if (!disposed && id === targetSession && generation === draftGeneration) updateAttachment(item.key, { status: 'error', error: errorMessage(error) });
      }
    }
    if (picker && id === targetSession && generation === draftGeneration) picker.value = '';
  }

  let downloading = $state<string[]>([]);
  async function download(file: import('#lib/types.ts').TempFile) {
    downloading = [...downloading, file.id];
    try { await companion.downloadFile(id, file); }
    catch (error) { toasts.show(errorMessage(error), 'error'); }
    finally { downloading = downloading.filter(fileId => fileId !== file.id); }
  }

  async function remove(fileId: string, name: string) {
    const targetSession = id;
    try {
      await companion.removeFile(targetSession, fileId);
      if (id !== targetSession || disposed) return;
      for (const item of attachments.filter((attachment) => attachment.uploaded?.id === fileId)) detachAttachment(item.key);
      toasts.show(name + ' removed.');
    } catch (error) {
      if (id === targetSession && !disposed) toasts.show(errorMessage(error), 'error');
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    dragging = false;
    void uploadFiles(event.dataTransfer?.files);
  }

  // Shell-style line prefixes for the activity transcript.
  const glyph: Record<ActivityEntry['kind'], string> = {
    assistant: '│',
    thinking: '∴',
    tool: '$',
    lifecycle: '·',
    notice: '◎',
    error: '!',
    user: '❯'
  };

  const diffStats = $derived({ add: changedFiles.reduce((total, file) => total + file.additions, 0), del: changedFiles.reduce((total, file) => total + file.deletions, 0), files: changedFiles.length });
</script>

<svelte:window onkeydown={menuKey} onpointerdown={closeMenuOutside} />
<svelte:head><title>{session ? sessionTitle(session) : 'Session'} · Pi Companion</title></svelte:head>

{#snippet fileContent(replacements: ReturnType<typeof fileReplacements>, written: boolean)}
  {#each replacements as replacement, index (index)}
    {@const patch = replacementDiff(replacement.before, replacement.after)}
    <div class="edit-patch">
      <div class="edit-patch-title"><Icon name="diff" size={14} />{written ? 'Written content · previous file not captured' : `Edit ${index + 1} · captured lines`}</div>
      {#if patch.length}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users must be able to scroll long patch lines) -->
        <div class="edit-patch-scroll" role="region" aria-label={written ? 'Written lines' : `Patch for edit ${index + 1}`} tabindex="0">
          <pre>{#each patch as line, lineIndex (lineIndex)}<span class="edit-patch-line {line.kind}">{line.marker} {line.text}</span>{/each}</pre>
        </div>
      {:else}<p>No text changes in the captured lines.</p>{/if}
    </div>
  {/each}
{/snippet}

{#if !session}
  <div class="page">
    <div class="card empty">
      <span class="empty-icon"><Icon name="sessions" /></span>
      {#if companion.connection !== 'online'}
        <h2>Waiting for workspace connection</h2>
        <p>We cannot confirm this session’s status until your workspace reconnects.</p>
      {:else}
        <h2>Session not found</h2>
        <p>It may have ended before the daemon restarted{companion.remote ? ', or your computer stopped sharing it' : ''}.</p>
      {/if}
      <a class="btn btn-sm" href="/sessions"><Icon name="back" size={16} />All sessions</a>
    </div>
  </div>
{:else}
  <div class="detail" class:reviewing={tab === 'changes'}>
    <header class="head">
      <a class="btn btn-ghost btn-icon" href="/sessions" aria-label="All sessions"><Icon name="back" /></a>
      <h1 class="title">
        <button type="button" aria-haspopup="dialog" aria-controls="session-info" bind:this={infoTrigger} aria-label="Session information: {sessionTitle(session)}. Status: {statusLabel[session.status]}" title="Show session information" onclick={() => infoDialog?.showModal()}>
          <span class="dot {session.status} session-dot" aria-hidden="true"></span>
          <span class="title-copy"><strong>{sessionTitle(session)}</strong><small>{statusLabel[session.status]} · {prettyPath(session.cwd)}</small></span>
          <Icon name="chevron" size={16} class="caret" />
        </button>
      </h1>
      {#if asks.length}
        <button class="badge count ask-count" onclick={() => (askOpen = true)} aria-label="{asks.length} {asks.length === 1 ? 'question' : 'questions'} waiting, open">
          {asks.length}
        </button>
      {/if}
      <details class="session-menu" bind:this={menuEl}>
        <summary class="btn btn-ghost btn-icon" aria-label="Session options" title="Session options"><Icon name="more" /></summary>
        <div class="menu-actions">
          {#if !readOnly}
            <button type="button" class="btn btn-ghost" onclick={() => selectTab('files')}><Icon name="folder" size={16} />Shared files{#if files.length}<span class="badge count quiet">{files.length}</span>{/if}</button>
            <button type="button" class="btn btn-ghost" onclick={() => selectTab('changes')}><Icon name="diff" size={16} />Review changes{#if diffStats.files}<span class="badge count quiet">{diffStats.files}</span>{/if}</button>
            {#if session.commands?.some(command => command.name === 'compact' && command.source === 'native')}
              <button type="button" class="btn btn-ghost" disabled={!canCompact} onclick={compactSession} title={canCompact ? 'Summarize earlier context without deleting session history' : 'Available when Pi is connected and idle'}><Icon name="compact" size={16} />{session.compacting ? 'Compacting session…' : 'Compact session'}</button>
            {/if}
          {/if}
          {#if modelSupported && !readOnly && !ended}
            <button type="button" class="btn btn-ghost" onclick={() => showModelPicker()} aria-haspopup="dialog"><Icon name="lightning" size={16} />Change model</button>
          {/if}
          <button type="button" class="btn btn-ghost background-menu-action" onclick={openBackground} aria-haspopup="dialog"><Icon name="activity" size={16} /><span>Background work</span><span class="badge count quiet">{activeBackgroundItems.length} active</span></button>
          <button type="button" class="btn btn-ghost" onclick={openTasks} aria-haspopup="dialog"><Icon name="plan" size={16} />Tasks<span class="badge count quiet">{completedTasks}/{taskLeaves.length}</span></button>
          <ArchiveSession {session} redirect />
          {#if !ended}<p>Only ended sessions can be archived.</p>{/if}
        </div>
      </details>
    </header>

    <dialog class="session-info clay" id="session-info" bind:this={infoDialog} aria-labelledby="session-info-heading" onclose={() => infoTrigger?.focus()}>
      <header>
        <div>
          <p>Session details</p>
          <h2 id="session-info-heading">{sessionTitle(session)}</h2>
        </div>
        <form method="dialog"><button class="btn btn-ghost btn-icon" aria-label="Close session details"><Icon name="close" size={20} /></button></form>
      </header>
      <dl class="session-facts">
        <div><dt>Status</dt><dd><span class="dot {session.status}" aria-hidden="true"></span> {statusLabel[session.status]}</dd></div>
        <div><dt>Started</dt><dd>{relativeTime(session.connectedAt)}</dd></div>
        <div class="session-path"><dt>Working directory</dt><dd><code>{session.cwd}</code></dd></div>
        {#if session.mainModel}<div><dt>Model</dt><dd>{session.mainModel}</dd></div>{/if}
        {#if session.effort}<div><dt>Thinking effort</dt><dd>{session.effort}</dd></div>{/if}
        <div><dt>Context{ended ? ' (last report)' : ''}</dt><dd title={session.telemetry?.context?.source}>{contextUsage(session.telemetry?.context)}</dd></div>
        <div><dt>Estimated cost</dt><dd title={session.telemetry?.cost?.source}>{estimatedCost(session.telemetry?.cost)}</dd></div>
        {#if companion.isAdmin}
          <div class="session-path"><dt>Sharing</dt><dd>{session.remoteEnabled ? 'Shared with devices' : 'Not shared · run /companion'}</dd></div>
        {/if}
      </dl>
    </dialog>

    <dialog class="background-popup background-list" bind:this={backgroundDialog} aria-labelledby="background-title" onclose={closeBackground}>
      <header><div><h2 id="background-title">Background work</h2><p>Shell jobs and agents from this session.{#if companion.connection !== 'online'} Showing the last report.{/if}</p></div><button type="button" class="btn btn-ghost btn-icon" aria-label="Close background work" onclick={() => backgroundDialog?.close()}><Icon name="close" /></button></header>
      <div class="background-tabs" role="group" aria-label="Filter background work by status">
        <button type="button" aria-pressed={backgroundTab === 'active'} onclick={() => backgroundTab = 'active'}>Active <span>{activeBackgroundItems.length}</span></button>
        <button type="button" aria-pressed={backgroundTab === 'stopped'} onclick={() => backgroundTab = 'stopped'}>Stopped <span>{stoppedBackgroundItems.length}</span></button>
      </div>
      {#if shownBackgroundItems.length}
        <ul>
          {#each shownBackgroundItems as item (item.kind + item.id)}
            <li><button type="button" class="background-item" onclick={() => openBackgroundDetail(item)} aria-haspopup="dialog">
              <span class="background-mark"><Icon name={item.icon} size={18} /></span>
              <span class="background-item-copy"><strong>{item.name}</strong><small>{item.kind} · {item.id}</small>{#if backgroundPreview(item.output)}<span class="background-item-output">{backgroundPreview(item.output)}</span>{:else}<span class="background-item-output quiet">No output reported yet</span>{/if}</span>
              <span class="background-item-meta"><span class="background-state" class:active={isBackgroundActive(item)}>{backgroundStatus(item, item.kind === 'Shell' ? 'running' : 'working')}</span>{#if isBackgroundActive(item) && item.startedAt !== undefined}<small class="background-elapsed">{elapsedTime(item.startedAt, backgroundNow)} elapsed</small>{/if}</span>
              <Icon name="chevron" size={16} class="background-chevron" />
            </button></li>
          {/each}
        </ul>
      {:else}
        <div class="background-empty"><Icon name="activity" size={22} /><strong>No {backgroundTab} work reported</strong><p>Shell jobs and subagents appear here when Pi reports them.</p></div>
      {/if}
    </dialog>

    <dialog class="background-popup background-detail" bind:this={backgroundDetailDialog} aria-labelledby="background-detail-title" onclose={() => selectedBackgroundKey = null}>
      <header><div><div class="background-kicker">Background work{#if selectedBackgroundKey} / {selectedBackgroundKey.kind}{/if}</div><h2 id="background-detail-title">{selectedBackgroundItem?.name ?? 'Task details'}</h2></div><button type="button" class="btn btn-ghost btn-icon" aria-label="Back to background work" title="Back to background work" onclick={() => backgroundDetailDialog?.close()}><Icon name="close" /></button></header>
      {#if selectedBackgroundItem}
        <dl>
          <div><dt>State</dt><dd>{backgroundStatus(selectedBackgroundItem, selectedBackgroundItem.kind === 'Shell' ? 'running' : 'working')}</dd></div>
          <div><dt>Started</dt><dd>{selectedBackgroundItem.startedAt ? new Date(selectedBackgroundItem.startedAt).toLocaleString() : 'Unknown'}</dd></div>
          <div><dt>Task ID</dt><dd><code>{selectedBackgroundItem.id}</code></dd></div>
        </dl>
        <section class="background-output" aria-labelledby="background-output-title">
          <h3 id="background-output-title">{selectedBackgroundItem.kind === 'Shell' ? 'Shell output' : 'Agent report'}</h3>
          {#if selectedBackgroundItem.output}
            <p>Latest reported snapshot · may be truncated</p>
            <pre>{selectedBackgroundItem.output}</pre>
          {:else}
            <p>Pi hasn’t reported {selectedBackgroundItem.kind === 'Shell' ? 'output' : 'a report'} for this task yet.</p>
          {/if}
        </section>
      {:else}<p class="subtle">This task is no longer in the latest report.</p>{/if}
    </dialog>

    <dialog class="background-popup task-popup" bind:this={taskDialog} aria-labelledby="tasks-title" onclose={focusSessionMenu}>
      <header><div><h2 id="tasks-title">Tracked tasks</h2><p>{completedTasks} of {taskLeaves.length} complete{#if companion.connection !== 'online'} · last reported{/if}</p></div><button type="button" class="btn btn-ghost btn-icon" aria-label="Close tracked tasks" onclick={() => taskDialog?.close()}><Icon name="close" /></button></header>
      {#if tasks.length}
        <progress class="task-progress" max={Math.max(taskLeaves.length, 1)} value={completedTasks} aria-label="Tracked tasks completed"></progress>
        <ol class="task-list" aria-label="Task list">
          {#each tasks as task (task.id)}
            <li class:subtask={Boolean(task.parentId)} data-status={task.status}>
              <span class="task-mark"><Icon name={task.status === 'completed' ? 'check' : task.status === 'in_progress' ? 'activity' : 'clock'} size={16} /></span>
              <div class="task-copy">
                <strong>{task.title}</strong>
                {#if task.status === 'in_progress' && task.activeForm}<small>{task.activeForm}</small>{/if}
                {#if task.details}<p>{task.details}</p>{/if}
                <span class="task-status">{taskLabels[task.status]}</span>
              </div>
            </li>
          {/each}
        </ol>
      {:else}<p class="task-empty">No tracked tasks in this session. Pi Jar tasks appear automatically; other extensions can publish compatible task snapshots.</p>{/if}
    </dialog>

    <dialog class="background-popup model-popup" bind:this={modelDialog} aria-labelledby="model-title" onclose={() => { if (!document.activeElement || document.activeElement === document.body) focusSessionMenu(); }}>
      <header>
        <div><h2 id="model-title">Change model</h2><p>Choose the model Pi will use for this session.</p></div>
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Close model picker" onclick={() => modelDialog?.close()}><Icon name="close" /></button>
      </header>
      <label class="model-search"><Icon name="search" size={16} /><span class="sr-only">Filter models</span><input class="input" type="search" placeholder="Search models or providers…" bind:value={modelFilter} /></label>
      {#if changingModel}<p class="model-note" role="status">Changing model…</p>
      {:else if !canChangeModel}<p class="model-note" role="status">Pi must be connected and idle to change models.</p>{/if}
      {#if shownModels.length}
        <ul class="model-list" aria-label="Available models">
          {#each shownModels as model (model.provider + '/' + model.id)}
            {@const current = session.mainModel === model.id && session.mainModelProvider === model.provider}
            <li><button type="button" class="model-item" disabled={current || !canChangeModel} onclick={() => changeModel(model.provider + '/' + model.id)}>
              <span><strong>{model.name || model.id}</strong><small>{model.provider}/{model.id}</small></span>
              {#if current}<span class="badge count quiet">Current</span>{/if}
            </button></li>
          {/each}
        </ul>
      {:else}<p class="model-note">{modelFilter ? 'No models match your search.' : 'Pi has not reported any available models.'}</p>{/if}
    </dialog>

    <dialog class="background-popup file-change-popup" bind:this={changeDialog} aria-labelledby="file-change-title" onclose={() => changeEntry = null}>
      <header>
        <div><h2 id="file-change-title">{changeEntry ? fileAction(changeEntry) : 'File change'}</h2>{#if changeSummary?.kind === 'file'}<p><code>{changeSummary.path}</code></p>{/if}</div>
        <button type="button" class="btn btn-ghost btn-icon" aria-label="Close file change" onclick={() => changeDialog?.close()}><Icon name="close" /></button>
      </header>
      {#if changeSummary?.kind === 'file' && changeSummary.replacements.length}
        <div class="change-modal-body">{@render fileContent(changeSummary.replacements, changeEntry?.title.toLowerCase() === 'write')}</div>
      {:else}<p class="change-modal-note">No file content was captured for this operation.</p>{/if}
      {#if changeParts?.result}<section class="background-output"><h3>Tool result</h3><pre>{changeParts.result}</pre></section>{/if}
    </dialog>

    {#if reconnecting}<div class="composer-notice" role="status">Pi is reconnecting. Your draft and attachments are kept.</div>{/if}
    {#if readOnly}<div class="composer-notice" role="status"><AutomatedSessionBadge /><p>Pi is following this automation’s instructions. You can answer its questions here; steering, plans, and file uploads are turned off.</p>{#if session.automationId}<a href={'/automations/' + encodeURIComponent(session.automationId)}>Open automation workspace →</a>{/if}</div>{/if}
    <section class="panel">
      {#if tab !== 'activity'}
        <header class="accessory-head">
          <button type="button" class="btn btn-ghost btn-sm" onclick={() => selectTab('activity')}><Icon name="back" size={16} />Activity</button>
          <h2><Icon name={tab === 'files' ? 'folder' : 'diff'} size={17} />{tab === 'files' ? 'Shared files' : 'Changed files'}</h2>
          <button type="button" class="btn btn-ghost btn-icon" aria-label="Close {tab === 'files' ? 'shared files' : 'changes'}" onclick={() => selectTab('activity')}><Icon name="close" size={16} /></button>
        </header>
      {/if}
      <input bind:this={fileInput} id="file-input" hidden type="file" multiple accept={companion.uploadPolicy.allowedUploadTypes.join(',') || undefined} disabled={ended || uploadBlocked} onchange={(e) => uploadFiles((e.currentTarget as HTMLInputElement).files)} />
      <div class="body" id="panel" role="region" aria-label={tab === 'activity' ? 'Session activity' : tab === 'files' ? 'Shared files' : 'Changes'}>
        {#if tab === 'activity'}
          <div class="term">
            <LocalLinks links={serverLinks} onopen={(url) => showPreview({ kind: 'bridge-endpoint', sessionId: id, url })} />
            <!-- Scrollable region must be keyboard-focusable (WCAG 2.1.1). -->
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="feed scroll" bind:this={feedEl} use:previewLinks={{ sessionId: id, files, loadFiles: previewFileList, onpreview: showPreview, onerror: previewError }} onscroll={onFeedScroll} tabindex="0" aria-label="Session activity">
              <p class="chat-heading"><Icon name="chat" size={16} />Conversation</p>
              {#if feed.length === 0}
                <p class="line dim"><span class="glyph">#</span><span>Waiting for Pi. Replies, tool calls and questions stream here.</span></p>
              {:else}
                {#snippet activityRow(row: ActivityRow)}
                    {@const entry = row.entry}
                    {@const index = row.index}
                    {@const liveThought = entry.kind === 'thinking' && index === feed.length - 1 && session.status === 'active'}
                    <li class="line {entry.kind} {entry.status ?? ''}" class:live-thought={liveThought}>
                      <span class="glyph" aria-hidden="true">{glyph[entry.kind]}</span>
                      <div class="line-main">
                        {#if entry.kind === 'tool'}
                          {@const parts = toolParts(entry)}
                          {@const summary = toolSummary(entry, parts.args)}
                          <div class="cmd">
                            {#if summary.kind === 'command'}
                              <b class="shell-label" title={summary.command}>{shellLabel(inputFor(entry, parts.args), entry.status)}</b>
                            {:else if isFileChange(entry)}
                              <b>{fileAction(entry)}</b>
                            {:else}
                              <b>{entry.title}</b>
                            {/if}
                            {#if entry.durationMs !== undefined}<span class="range">{durationLabel(entry.durationMs)}</span>{/if}
                            {#if entry.status === 'running'}<span class="state run">running</span>
                            {:else if entry.status === 'ok'}<span class="state ok">ok</span>
                            {:else if entry.status === 'error'}<span class="state err">failed</span>{/if}
                          </div>
                          {#if entry.progress}<pre class="tool-progress">{entry.progress}</pre>{/if}
                          {#if row.children.length}
                            <details class="nested-calls" open={entry.status !== 'ok' || row.children.some(child => child.entry.status === 'error')}>
                              <summary>{row.children.length} nested {row.children.length === 1 ? 'call' : 'calls'}{#if row.children.some(child => child.entry.status === 'error')} · {row.children.filter(child => child.entry.status === 'error').length} failed{/if}</summary>
                              <ol>{#each row.children as child (child.entry.id)}{@render activityRow(child)}{/each}</ol>
                            </details>
                          {/if}
                          {#if summary.kind === 'command' && parts.result}
                            {@const lines = lineCount(parts.result)}
                            <details class="out" open={entry.status === 'error'}>
                              <summary>Full output · {lines} {lines === 1 ? 'line' : 'lines'}</summary>
                              <pre class:error-output={entry.status === 'error'}>{parts.result}</pre>
                            </details>
                          {:else if summary.kind === 'file'}
                            <div class="tool-summary">
                              <code class="path-chip">{summary.path}</code>
                              {#if summary.range}<span class="range">{summary.range}</span>{/if}
                            </div>
                            {#if isFileChange(entry)}
                              <div class="change-actions">
                                {#if summary.replacements.length}
                                  <details class="edit-snippet">
                                    <summary>Preview change{summary.replacements.length > 1 ? ` · ${summary.replacements.length} edits` : ''}</summary>
                                    {@render fileContent(summary.replacements, entry.title.toLowerCase() === 'write')}
                                  </details>
                                {/if}
                                <button type="button" class="btn btn-ghost btn-sm" aria-haspopup="dialog" aria-label="Open details for {summary.path}" onclick={() => openFileChange(entry)}><Icon name="maximize" size={14} />Details</button>
                              </div>
                            {/if}
                          {:else if summary.kind === 'search'}
                            <div class="tool-summary">
                              {#if summary.pattern}<code class="pattern">{summary.pattern}</code>{/if}
                              {#if summary.path}<code class="path-chip">{summary.path}</code>{/if}
                            </div>
                          {:else if summary.kind === 'questions'}
                            {#if summary.questions.length}
                              <ul class="question-list">{#each summary.questions as question}<li>{question}</li>{/each}</ul>
                            {/if}
                          {:else if summary.kind === 'values' && summary.values.length}
                            <dl class="tool-values">
                              {#each summary.values as value}
                                <div><dt>{value.key}</dt><dd>{value.value}</dd></div>
                              {/each}
                            </dl>
                          {/if}
                          {#if parts.result && summary.kind !== 'command' && !isFileChange(entry)}
                            {@const lines = lineCount(parts.result)}
                            <details class="out" open={entry.status === 'error'}>
                              <summary>output · {lines} {lines === 1 ? 'line' : 'lines'}</summary>
                              <pre class:error-output={entry.status === 'error'}>{parts.result}</pre>
                            </details>
                          {/if}
                        {:else if entry.kind === 'lifecycle'}
                          <span>{entry.title}{entry.body ? ' · ' + entry.body : ''}</span>
                        {:else if entry.kind === 'notice'}
                          <pre><b>{entry.title}:</b> {entry.body}</pre>
                        {:else if entry.kind === 'error'}
                          <pre><b>{entry.title}:</b> {entry.body}</pre>
                        {:else if entry.kind === 'thinking'}
                          <details class="thought" class:live={liveThought}>
                            <summary>
                              {#if liveThought}
                                <span class="thought-label shimmer">Thinking</span><span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                              {:else}
                                <span class="thought-label">{thoughtLabel(entry, feed[index + 1])}</span>
                              {/if}
                            </summary>
                            <div class="md thought-body" use:prettify={{ text: entry.body, final: !liveThought }}>{@html renderMarkdown(entry.body)}</div>
                          </details>
                        {:else if entry.kind === 'assistant'}
                          {@const final = entry !== feed.at(-1) || session.status !== 'active'}
                          <div class="speaker">Pi</div>
                          <div class="md" use:prettify={{ text: entry.body, final }}>{@html renderMarkdown(entry.body)}</div>
                        {:else if entry.kind === 'user'}
                          <div class="speaker">You <span>{entry.title === 'You' ? 'Message' : entry.title.replace('You · ', '')}</span></div>
                          {@const command = slashToken(entry.body)}
                          <pre class="user-message">{#if command}<code class="sent-slash">{command.token}</code>{command.rest}{:else}{entry.body}{/if}</pre>
                        {:else}
                          <pre>{entry.body}</pre>
                        {/if}
                      </div>
                      <time datetime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
                    </li>
                {/snippet}
                <ol aria-live="polite" aria-relevant="additions">
                  {#each activityGroups as group (group.id)}
                    {#if group.routine}
                      <li class="routine-activity"><details><summary>Agent activity · {group.rows.length} {group.rows.length === 1 ? 'event' : 'events'}</summary>
                        <ol>{#each group.rows as row (row.entry.id)}{@render activityRow(row)}{/each}</ol>
                      </details></li>
                    {:else}
                      {@render activityRow(group.rows[0])}
                    {/if}
                  {/each}
                </ol>
              {/if}
              {#if session.status === 'active'}
                <p class="line working" role="status"><span class="glyph" aria-hidden="true">›</span><span>Pi is working<span class="cursor" aria-hidden="true"></span></span></p>
              {/if}
            </div>
            {#if unseen > 0 && !follow}
              <button class="btn btn-sm jump" onclick={jumpToLatest}>Jump to latest<Icon name="chevron" size={14} /></button>
            {/if}
          </div>
        {:else if tab === 'files'}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users must be able to scroll this region) -->
          <div class="pane scroll" tabindex="0" role="region" aria-label="Session files">
            <div
              class="tile sunken dropzone"
              class:dragging
              data-dropzone
              role="group"
              aria-label="Upload files"
              ondragenter={(e) => { e.preventDefault(); dragging = !ended; }}
              ondragover={(e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = ended ? 'none' : 'copy'; }}
              ondragleave={(e) => { if (!(e.currentTarget as Element).contains(e.relatedTarget as Node)) dragging = false; }}
              ondrop={onDrop}>
              <span class="empty-icon"><Icon name="upload" /></span>
              <strong>{uploading ? 'Uploading…' : 'Share files with Pi'}</strong>
              <p class="muted">Private to this session and deleted when it ends.</p>
              <button type="button" class="btn-bento primary pick" class:disabled={ended} disabled={ended || uploading > 0 || uploadBlocked} onclick={() => fileInput?.click()}><Icon name="plus" size={18} />Choose files</button>
            </div>
            {#if invalidAttachments}
              <ul class="upload-errors" aria-label="Attachment errors">{#each attachments.filter((attachment) => attachment.status === 'error') as attachment (attachment.key)}<li role="alert"><strong>{attachment.file.name}</strong>: {attachment.error}<button type="button" class="btn btn-sm" onclick={() => detachAttachment(attachment.key)}>Dismiss</button></li>{/each}</ul>
            {/if}

            {#if files.length}
              <div class="segmented file-source" role="group" aria-label="Shared file source">
                <button type="button" aria-pressed={fileSource === 'all'} onclick={() => (fileSource = 'all')}>All files</button>
                <button type="button" aria-pressed={fileSource === 'agent'} onclick={() => (fileSource = 'agent')}>Agent</button>
                <button type="button" aria-pressed={fileSource === 'user'} onclick={() => (fileSource = 'user')}>You</button>
              </div>
              <div class="file-filter"><label for="shared-file-filter">Filter by filename</label><input id="shared-file-filter" class="input" type="search" placeholder="Search shared files…" bind:value={fileFilter} /><span class="muted">{filteredFiles.length} of {files.length} files</span></div>
              {#if !filteredFiles.length}<p class="muted" role="status">No files match these filters.</p>{/if}
              <ul class="bento file-list">
                {#each filteredFiles as file (file.id)}
                  <li class="tile file">
                    <Icon name="file" />
                    <div class="file-main">
                      <strong title={file.name}>{file.name}</strong>
                      <span class="chips"><span class="chip" title="File upload source">{file.source === 'agent' ? 'Agent' : file.source === 'user' ? 'You' : 'Unknown'}</span><span class="chip">{formatBytes(file.size)}</span><span class="chip">{relativeTime(file.createdAt)}</span></span>
                    </div>
                    <button class="btn" aria-label="Preview {file.name}" onclick={() => showPreview({ kind: 'file', sessionId: id, file })}><Icon name="file" size={16} />Preview</button>
                    <button class="btn" aria-label="Download {file.name}" disabled={downloading.includes(file.id)} onclick={() => download(file)}><Icon name="download" size={16} />{downloading.includes(file.id) ? 'Downloading…' : 'Download'}</button>
                    <button class="btn btn-ghost btn-icon" aria-label="Remove {file.name}" onclick={() => remove(file.id, file.name)}><Icon name="trash" size={16} /></button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {:else if tab === 'changes'}
          <div class="changes">
            <div class="changes-bar">
              <div class="segmented" role="group" aria-label="Which changes">
                <button aria-pressed={!staged} disabled={ended} onclick={() => loadDiff(false)}>Unstaged</button>
                <button aria-pressed={staged} disabled={ended} onclick={() => loadDiff(true)}>Staged</button>
              </div>
              <details class="review-options">
                <summary class="btn btn-ghost" aria-label="Review options and warnings"><Icon name="settings" size={16} /><span>Options</span>{#if diffFilter}<span class="filter-active" aria-label="File filter active"></span>{/if}</summary>
                <div class="review-options-body">
                  <div class="worktree-bar">
                    <label for="changes-worktree">Worktree</label>
                    <select id="changes-worktree" class="input" value={reviewWorktree ?? diff?.worktree ?? ''} disabled={ended || reconnecting || !diff?.worktrees?.length} onchange={event => loadDiff(staged, event.currentTarget.value, 'worktree')}>
                      {#if !diff?.worktrees?.length}<option value="">Session directory</option>{/if}
                      {#each diff?.worktrees ?? [] as tree (tree.path)}<option value={tree.path} disabled={Boolean(tree.error)}>{tree.branch} · {prettyPath(tree.path)}</option>{/each}
                    </select>
                  </div>
                  <div class="segmented" role="group" aria-label="Change scope">
                    <button type="button" aria-pressed={diffScope === 'session'} disabled={ended || reconnecting} onclick={() => loadDiff(staged, reviewWorktree, 'session')}>Session edits</button>
                    <button type="button" aria-pressed={diffScope === 'worktree'} disabled={ended || reconnecting} onclick={() => loadDiff(staged, reviewWorktree, 'worktree')}>Entire worktree</button>
                  </div>
                  <p class="scope-note">{diff?.scope === 'session' ? 'Shows Git changes for files edited in the current session branch.' : 'Shows Git changes in the selected worktree.'}</p>

                  {#if diff?.warnings?.length}<p class="diff-warning" role="status">{diff.warnings.join(' ')}</p>{/if}
                </div>
              </details>
              <button class="btn btn-ghost btn-icon refresh" aria-label="Refresh changes" onclick={() => loadDiff()} disabled={ended}><Icon name="refresh" size={16} /></button>
            </div>
            {#if changedFiles.length || diffFilter}
              <div class="diff-overview">
                <label class="diff-filter"><Icon name="search" size={16} /><span class="sr-only">Filter changed files</span><input class="input" type="search" placeholder="Filter changed files…" bind:value={diffFilter} /></label>
                <p class="diff-count diff-total" aria-live="polite">
                  <span>{#if diffFilter}{shownChangedFiles.length} of {/if}{diffStats.files} {diffStats.files === 1 ? 'file' : 'files'}</span>
                  <span class="diff-delta"><span class="plus" aria-label="{diffStats.add} additions">+{diffStats.add}</span><span class="minus" aria-label="{diffStats.del} deletions">−{diffStats.del}</span></span>
                </p>
              </div>
            {/if}
            {#if shownChangedFiles.length}
              <nav class="diff-navigation" aria-label="Changed file navigation">
                <label for="changes-file" class="sr-only">Select changed file</label>
                <select id="changes-file" class="input" value={selectedDiffFile?.path ?? ''} onchange={event => (selectedDiffPath = event.currentTarget.value)}>
                  {#each shownChangedFiles as file (file.id)}<option value={file.path}>{file.path}{file.isNew ? ' · New' : ''}{file.binary ? ' · Binary' : ''}</option>{/each}
                </select>
                <span class="diff-count">{selectedDiffIndex + 1} / {shownChangedFiles.length}</span>
                <button class="btn btn-icon" aria-label="Previous changed file" disabled={selectedDiffIndex <= 0} onclick={() => (selectedDiffPath = shownChangedFiles[selectedDiffIndex - 1].path)}>↑</button>
                <button class="btn btn-icon" aria-label="Next changed file" disabled={selectedDiffIndex >= shownChangedFiles.length - 1} onclick={() => (selectedDiffPath = shownChangedFiles[selectedDiffIndex + 1].path)}>↓</button>
              </nav>
            {/if}
            {#key `${diff?.worktree}:${staged}:${selectedDiffFile?.id}`}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users must be able to scroll this region) -->
            <div class="diff scroll" tabindex="0" role="region" aria-label="Changed files">
              {#if !diff || diff.loading}
                <p class="subtle none">{ended ? 'Changes are unavailable after the session ends.' : companion.connection !== 'online' ? 'Reconnect to your workspace to load changes.' : 'Loading changes…'}</p>
              {:else if diff.error}<p class="subtle none">Changes unavailable. {diff.error}</p>
              {:else if !changedFiles.length}
                <div class="none">
                  <p>No {diff.staged ? 'staged' : 'unstaged'} changes{diff.scope === 'session' ? ' in files with recorded session edits' : ''}.</p>
                  {#if diff.scope === 'session' && !ended && !reconnecting}
                    <button type="button" class="btn btn-sm" onclick={() => loadDiff(staged, reviewWorktree, 'worktree')}>Review entire worktree</button>
                  {/if}
                </div>
              {:else if !shownChangedFiles.length}<div class="none"><p>No changed files match “{diffFilter}”.</p><button type="button" class="btn btn-sm" onclick={() => (diffFilter = '')}>Clear file filter</button></div>
              {:else}
                {#each selectedDiffFile ? [selectedDiffFile] : [] as file (file.id)}
                  <details class="diff-file" open>
                    <summary class="diff-file-head">
                      <Icon name="chevron" size={16} class="diff-caret" />
                      <div class="diff-label"><strong><Icon name="file" size={16} /><code>{file.path}</code></strong>{#if file.oldPath && file.newPath && file.oldPath !== file.newPath}<span class="diff-rename">{file.isCopy ? 'Copied from' : 'Renamed from'} <code>{file.oldPath}</code></span>{/if}</div>
                      <span class="file-change-counts">{#if file.isNew}<span class="chip new-file">New</span>{/if}{#if file.binary}<span class="chip">Binary file</span>{:else if file.previewUnavailable}<span class="chip">No preview</span>{:else}<span class="chip plus">+{file.additions}</span><span class="chip minus">−{file.deletions}</span>{/if}</span>
                    </summary>
                    <!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard users must be able to scroll long patch lines) -->
                    <div class="diff-code scroll-x" tabindex="0" role="region" aria-label="Patch for {file.path}">
                      <pre>{#each numberDiffLines(file) as line, index (`${file.id}:${index}`)}<span class="diff-line {line.lineClass}" class:add={line.lineClass === 'add'} class:del={line.lineClass === 'del'} class:hunk={line.lineClass === 'hunk'}><span class="diff-line-number">{line.oldLine ?? ''}</span><span class="diff-line-number">{line.newLine ?? ''}</span><span class="diff-line-text">{line.text || ' '}</span></span>{/each}</pre>
                    </div>
                  </details>
                {/each}
              {/if}
            </div>
            {/key}
          </div>
        {/if}
      </div>

      {#if !ended && asks.length && !askOpen}
        <button type="button" class="ask-pill" onclick={() => (askOpen = true)}>
          <Icon name="question" size={16} />
          <span>Pi is waiting for your answer</span>
          <span class="badge count">{asks.length}</span>
        </button>
      {/if}

      {#if tab === 'activity'}
        <form class="composer" onsubmit={(event) => { event.preventDefault(); submit(); }}>
          {#if readOnly}
            <p class="ended"><span class="glyph">~</span>Automation controls are on the automation detail page.</p>
          {:else if ended}
            <p class="ended"><span class="glyph">!</span>Session ended. History is read-only.</p>
          {:else}
            <PendingMessages items={pendingMessages} onedit={editAgain} ondismiss={(item) => companion.dismissMessage(item.id)} />
            {#if attachments.length}
              <ul class="selected-attachments" aria-label="Files attached to this message">
                {#each attachments as attachment (attachment.key)}
                  <li class="attachment-card" class:invalid={attachment.status === 'error'}>
                    {#if attachment.preview && attachment.status !== 'error'}<img class="attachment-preview" src={attachment.preview} alt="" onerror={() => markPreviewUnavailable(attachment.key)} />{:else}<span class="attachment-icon"><Icon name={attachment.status === 'error' ? 'alert' : 'file'} size={20} /></span>{/if}
                    <div class="attachment-copy"><strong title={attachment.file.name}>{attachment.file.name}</strong><span>{formatBytes(attachment.file.size)} · {attachment.status === 'uploading' ? 'Uploading…' : attachment.status === 'ready' ? 'Ready' : 'Not attached'}</span>{#if attachment.error}<p class="attachment-error" role="alert">{attachment.error}</p>{/if}{#if attachment.previewUnavailable && attachment.status === 'ready'}<p class="attachment-preview-note">Preview unavailable. File is still attached.</p>{/if}</div>
                    <button type="button" class="btn btn-ghost btn-icon attachment-remove" aria-label="Remove attachment: {attachment.file.name}" title="Remove from this message; uploaded files remain in Shared files" disabled={attachment.status === 'uploading'} onclick={() => detachAttachment(attachment.key)}><Icon name="close" size={14} /></button>
                  </li>
                {/each}
              </ul>
            {/if}
            <div class="prompt-row">
              {#if slashMatches.length}<div class="slash-picker" id="slash-suggestions" role="listbox" aria-label="Available slash commands">{#each slashMatches as command, index (command.name)}<div id={'slash-option-' + index} role="option" aria-selected={index === activeSlashIndex}><button type="button" tabindex="-1" onpointerdown={event => event.preventDefault()} onclick={() => chooseSlash(command.name)}><span class="slash-command"><Icon name={command.source === 'skill' ? 'brain' : command.source === 'prompt' ? 'file' : 'lightning'} size={16} /><strong>/{command.name}</strong><span class="slash-kind">{command.source === 'native' ? 'Native' : command.source === 'prompt' ? 'Template' : command.source === 'skill' ? 'Skill' : 'Extension'}</span></span>{#if command.description}<small>{command.description}</small>{/if}</button></div>{/each}</div>{/if}
              {#if chosenCommand && !slashMatches.length}
                <code class="composer-command" title={chosenCommand.description}>/{chosenCommand.name}</code>
              {/if}
              <label class="sr-only" for="prompt">{mode === 'plan' ? 'Plan request for Pi' : 'Message Pi'}</label>
              <textarea
                id="prompt"
                rows="1"
                bind:this={promptEl}
                bind:value={prompt}
                oninput={() => { slashIndex = 0; slashDismissed = false; autosize(); }}
                aria-controls={slashMatches.length ? 'slash-suggestions' : undefined}
                aria-activedescendant={slashMatches.length ? 'slash-option-' + activeSlashIndex : undefined}
                onkeydown={onComposerKey}
                title="Enter sends on desktop; Shift+Enter adds a line. On touch keyboards, Enter adds a line."
                placeholder={mode === 'plan' ? 'Plan current conversation…' : steer && session.status === 'active' ? 'Steer the current turn…' : 'Message Pi…'}></textarea>
            </div>
            <div class="composer-bar">
              <div class="mode-switch segmented" role="group" aria-label="Message mode">
                <button type="button" aria-pressed={mode === 'auto'} title="Send a normal prompt; does not change Pi permissions" onclick={() => (mode = 'auto')}>Auto</button>
                <button type="button" aria-pressed={mode === 'plan'} title="Run /plan; leave the message empty to use the current conversation" onclick={() => (mode = 'plan')}><Icon name="plan" size={14} />Plan</button>
              </div>
              {#if session.status === 'active' && mode === 'auto'}
                <label class="toggle" title="Send into the turn Pi is working on instead of queueing a new prompt">
                  <input type="checkbox" bind:checked={steer} />
                  <span class="track" aria-hidden="true"></span>
                  Steer
                </label>
              {/if}
              <div class="composer-actions"><button type="button" class="btn btn-ghost btn-icon slash-button" title="Browse Pi commands" aria-label="Browse Pi slash commands" disabled={Boolean(prompt.trim() && !/^\s*\/[^\s]*$/.test(prompt))} onclick={showSlashPicker}><span aria-hidden="true">/</span></button><button type="button" class="btn btn-ghost btn-icon attach" aria-label={uploading ? 'Uploading files' : 'Attach files'} title="Attach files" disabled={reconnecting || uploading > 0 || uploadBlocked} onclick={() => fileInput?.click()}><Icon name="attach" size={20} /></button></div>
            </div>
            {#if uploading || invalidAttachments}<p class="composer-notice" role="status">{uploading ? 'Wait for attachments to finish uploading before sending.' : 'Fix or remove invalid attachments before sending.'}</p>{/if}
            <button class="btn btn-primary send" aria-label={mode === 'plan' ? 'Send plan request' : steer && session.status === 'active' ? 'Steer current turn' : 'Send message'} disabled={submitting || reconnecting || session.compacting || companion.connection !== 'online' || uploading > 0 || invalidAttachments || (mode === 'auto' && !prompt.trim() && !attachments.some((attachment) => attachment.status === 'ready'))}>
              <Icon name="send" size={18} /><span>{submitting ? 'Sending…' : mode === 'plan' ? !prompt.trim() && !attachments.length ? 'Plan current conversation' : 'Send plan request' : steer && session.status === 'active' ? 'Steer current turn' : 'Send message'}</span>
            </button>
          {/if}
        </form>
      {/if}
    </section>
  </div>

  {#if isBridgeTarget(preview)}
    <BridgePreview target={preview} onfile={(file) => showPreview({ kind: 'file', sessionId: id, file })} onclose={() => preview = null} />
  {:else if preview}
    <ArtifactPreview target={preview} onclose={() => preview = null} />
  {/if}
  {#if !ended}
    <AskSheet sessionId={id} {asks} bind:open={askOpen} />
    <TerminalPopup sessionId={id} popups={session?.popups ?? []} />
  {/if}
{/if}

<style>
  .background-popup { width: min(520px, calc(100vw - 32px)); max-height: min(640px, calc(100dvh - 40px)); margin: auto; padding: 20px; border: 1px solid var(--border); border-radius: 24px; color: var(--text); background: var(--surface); box-shadow: var(--clay-raised); overflow: auto; }
  .background-popup::backdrop { background: rgb(0 0 0 / 35%); }
  .background-popup header { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; }
  .background-popup h2 { margin: 0; font-size: 1.1rem; }
  .background-popup header p { margin: 6px 0 0; color: var(--text-2); font-size: 0.8rem; }
  .background-popup header button { flex: none; min-width: 44px; min-height: 44px; }
  .background-list { width: min(580px, calc(100vw - 24px)); }
  .background-list ul { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
  .background-list li, .task-list li { padding: 0; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); }
  .background-menu-action .count { margin-left: auto; }
  .background-item { width: 100%; min-height: 60px; display: flex; align-items: center; gap: 10px; padding: 10px; border: 0; border-radius: inherit; color: inherit; text-align: left; background: transparent; cursor: pointer; }
  .background-item:hover { background: var(--surface-3); }
  .background-mark { flex: none; display: grid; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--surface-3); color: var(--text-2); }
  .background-item-copy { flex: 1; min-width: 0; display: grid; gap: 3px; }
  .background-item-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); }
  .background-item-output { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); font: .75rem/1.4 var(--mono); }
  .background-item-output.quiet { font-family: inherit; font-style: italic; }
  .background-item-meta { display: grid; justify-items: end; gap: 3px; text-align: right; }
  .background-item :global(.background-chevron) { flex: none; color: var(--text-2); }
  .background-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; margin: 16px 0 12px; padding: 4px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); }
  .background-tabs button { min-height: 44px; padding: 0 8px; border: 1px solid transparent; border-radius: 8px; color: var(--text-2); background: transparent; cursor: pointer; }
  .background-tabs button[aria-pressed='true'] { border-color: var(--accent-line); color: var(--accent-text); background: var(--accent-soft); font-weight: 650; }
  .background-tabs span { margin-left: 4px; font-variant-numeric: tabular-nums; }
  .background-empty { display: grid; justify-items: center; gap: 6px; padding: 24px 12px; border: 1px dashed var(--border-strong); border-radius: 12px; text-align: center; color: var(--text-2); }
  .background-empty p { margin: 0; font-size: .8rem; }
  .background-detail { width: min(760px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); }
  .background-detail::backdrop { background: rgb(0 0 0 / 24%); }
  .background-detail h2 { overflow-wrap: anywhere; }
  .background-kicker { margin-bottom: 6px; color: var(--text-2); font-size: .75rem; }
  .background-detail dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(9rem, 100%), 1fr)); gap: 12px; margin: 16px 0 0; padding: 12px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); font-size: .85rem; }
  .background-detail dt { margin-bottom: 3px; color: var(--text-2); font-size: .75rem; }
  .background-detail dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
  .background-popup strong { font-size: 0.875rem; overflow-wrap: anywhere; }
  .background-state { padding: 2px 7px; border-radius: 6px; background: var(--surface-3); color: var(--text-2); font-size: .75rem; }
  .background-state.active { background: var(--accent-soft); color: var(--accent-text); }
  .background-elapsed { color: var(--text-2); font-size: .75rem; font-variant-numeric: tabular-nums; }
  .model-popup { width: min(620px, calc(100vw - 24px)); }
  .model-popup[open] { display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
  .model-search { display: flex; align-items: center; gap: 8px; }
  .model-search input { flex: 1; min-width: 0; }
  .model-list { display: grid; gap: 6px; min-height: 0; margin: 0; padding: 2px; overflow: auto; list-style: none; }
  .model-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-height: 54px; padding: 9px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2); color: var(--text); text-align: start; }
  .model-item:not(:disabled) { cursor: pointer; }
  .model-item:not(:disabled):hover { background: var(--surface-3); }
  .model-item small { display: block; margin-top: 3px; color: var(--text-2); overflow-wrap: anywhere; }
  .model-note { margin: 0; color: var(--text-2); font-size: .85rem; }
  .background-output { margin-top: 18px; }
  .background-output h3 { margin: 0 0 4px; font-size: .95rem; }
  .background-output p { margin: 0 0 10px; color: var(--text-2); font-size: .8rem; }
  .background-output pre { margin: 0; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--code-bg); font: .82rem/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  .task-popup { width: min(600px, calc(100vw - 24px)); }
  .task-popup[open] { display: flex; flex-direction: column; gap: 14px; overflow: hidden; }
  .task-popup header, .task-progress { flex: none; }
  .task-progress { width: 100%; height: 8px; accent-color: var(--accent); }
  .task-list { display: grid; gap: 8px; min-height: 0; overflow: auto; overscroll-behavior: contain; margin: 0; padding: 0; list-style: none; }
  .task-list li { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 10px; padding: 12px; }
  .task-list li.subtask { margin-inline-start: clamp(10px, 4vw, 24px); }
  .task-mark { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--surface-3); color: var(--text-2); }
  .task-copy { display: grid; gap: 4px; }
  .task-copy strong { line-height: 1.45; }
  .task-list small, .task-list p, .task-empty { margin: 0; color: var(--text-2); font-size: .8rem; line-height: 1.5; overflow-wrap: anywhere; }
  .task-status { justify-self: start; margin-top: 2px; padding: 3px 8px; border-radius: 8px; background: var(--surface-3); color: var(--text-2); font-size: .75rem; white-space: nowrap; }
  .task-list [data-status='in_progress'] { border-color: var(--accent-line); }
  .task-list [data-status='in_progress'] :is(.task-mark, .task-status) { background: var(--accent-soft); color: var(--accent-text); }
  .task-list [data-status='completed'] :is(.task-mark, .task-status) { color: var(--ok); }
  .shell-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 0 1 auto !important; min-width: 0; }
  /* Fills the content area; only regions inside the panel scroll. */
  .detail {
    height: 100%;
    width: min(1180px, 100%);
    margin: 0 auto;
    padding: 16px 28px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  .head {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    padding: 8px;
    border: 1px solid var(--border);
    border-radius: 18px;
    background: var(--surface);
  }

  .head > .btn-icon { width: 48px; min-width: 48px; min-height: 48px; border: 1px solid var(--border); border-radius: 16px; background: var(--surface-2); box-shadow: var(--clay-soft); }

  .title {
    flex: 1;
    min-width: 0;
    font-size: 1.15rem;
  }

  .title button {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    min-height: 48px;
    padding: 0 8px;
    border: 0;
    border-radius: 12px;
    background: none;
    font: inherit;
    letter-spacing: inherit;
    text-align: left;
  }

  .title button:hover { background: var(--surface-2); box-shadow: var(--clay-soft); }
  .title .session-dot { flex: none; width: 10px; height: 10px; box-shadow: 0 0 0 4px var(--surface-2), var(--clay-soft); }
  .session-info {
    width: min(35rem, calc(100% - 24px));
    max-height: calc(100dvh - 32px);
    margin: auto;
    padding: clamp(14px, 4vw, 24px);
    color: var(--text);
    overflow: auto;
  }
  .session-info::backdrop { background: rgb(16 12 24 / 0.54); }
  .session-info > header { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 12px; }
  .session-info header p { margin: 0 0 4px; color: var(--accent-text); font-size: .82rem; font-weight: 700; }
  .session-info h2 { margin: 0; font-size: 1.25rem; overflow-wrap: anywhere; }
  .session-info button { min-width: 44px; min-height: 44px; border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .session-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: 10px; margin: 16px 0 0; }
  .session-facts > div { padding: 12px; border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .session-path { grid-column: 1 / -1; }
  .session-facts dt { color: var(--text-2); font-size: .8rem; }
  .session-facts dd { margin: 4px 0 0; overflow-wrap: anywhere; }
  .session-facts code { font-size: .86rem; }

  .title-copy { display: grid; min-width: 0; gap: 3px; }
  .title-copy strong, .title-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .title-copy small { color: var(--text-2); font-size: .75rem; font-weight: 500; }
  .title button { color: var(--text); }

  .title :global(.caret) {
    flex: none;
    color: var(--text-3);
    transition: rotate 150ms var(--ease);
  }

  .ask-count {
    cursor: pointer;
    min-height: 44px;
    min-width: 44px;
  }

  .panel {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .session-menu { position: relative; flex: none; }
  .session-menu summary { display: grid; place-items: center; list-style: none; cursor: pointer; width: 48px; min-width: 48px; min-height: 48px; padding: 0; border: 1px solid var(--border); border-radius: 16px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .session-menu summary:hover { background: var(--surface-3); }
  .session-menu[open] > summary, .session-menu summary:active { box-shadow: var(--clay-pressed); }
  .session-menu summary::-webkit-details-marker { display: none; }
  .session-menu > summary::before { display: none; }
  .menu-actions {
    position: absolute;
    z-index: 30;
    top: calc(100% + 6px);
    right: 0;
    width: min(260px, calc(100vw - 28px));
    display: grid;
    gap: 8px;
    padding: 6px;
    border: 1px solid var(--border-strong);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--clay-raised);
  }
  .menu-actions > button { justify-content: flex-start; min-height: 44px; }
  .menu-actions p { margin: 2px 10px 6px; color: var(--text-3); font-size: 0.75rem; }
  .accessory-head { display: flex; align-items: center; gap: 10px; min-height: 44px; }
  .accessory-head h2 { display: flex; align-items: center; gap: 8px; flex: 1; margin: 0; font-size: 0.95rem; }
  .accessory-head > button { border: 1px solid var(--border); border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }

  .body {
    position: relative;
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: var(--clay-radius);
    background: var(--surface);
    box-shadow: var(--clay-raised);
    overflow: hidden;
  }

  /* ---------- Terminal transcript ---------- */

  /* The shell follows the app theme. */
  .term,
  .composer {
    --term-bg: var(--code-bg);
    --term-line: var(--border);
    --term-text: var(--text);
    --term-dim: var(--text-3);
    --term-accent: var(--accent-text);
    --term-ok: var(--ok);
    --term-err: var(--danger);
  }

  .term {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    background: var(--term-bg);
    color: var(--term-text);
  }

  .feed {
    flex: 1;
    min-height: 0;
    padding: 14px 16px 18px;
    font-family: var(--mono);
    font-size: 0.84rem;
    line-height: 1.6;
  }

  .feed ol {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 6px;
  }

  .line {
    display: grid;
    grid-template-columns: 1.4ch minmax(0, 1fr) auto;
    column-gap: 1ch;
    margin: 0;
  }

  .glyph {
    color: var(--term-dim);
    user-select: none;
  }

  .line-main {
    min-width: 0;
  }

  .line pre {
    margin: 0;
    font: inherit;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .line time {
    color: var(--term-dim);
    font-size: 0.72rem;
    font-variant-numeric: tabular-nums;
  }

  .dim, .lifecycle { color: var(--term-dim); }
  .chat-heading { display: flex; align-items: center; gap: 8px; margin: 0 0 16px; padding-bottom: 10px; border-bottom: 1px solid var(--term-line); color: var(--term-dim); font: 650 .82rem var(--sans, sans-serif); }
  .routine-activity { min-width: 0; font-family: var(--sans, sans-serif); }
  .routine-activity > details { border: 1px solid var(--term-line); border-radius: 10px; }
  .routine-activity summary { padding: 10px 12px; cursor: pointer; color: var(--term-dim); }
  .routine-activity ol { padding: 0 12px 10px; }
  .file-change-popup { width: min(820px, calc(100vw - 24px)); max-height: calc(100dvh - 24px); }
  .file-change-popup code { overflow-wrap: anywhere; }
  .change-modal-body, .change-modal-note { margin-top: 16px; }
  .change-actions { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
  .change-actions details { width: 100%; }
  .file-change-popup .edit-patch-scroll { max-height: 50dvh; }

  .line.user {
    margin: 14px 0 14px clamp(0px, 4vw, 36px);
    padding: 14px 16px;
    border: 1px solid color-mix(in srgb, var(--term-accent) 40%, transparent);
    border-left: 4px solid var(--term-accent);
    border-radius: 14px;
    background: color-mix(in srgb, var(--term-accent) 9%, var(--term-bg));
    box-shadow: 0 2px 8px rgb(0 0 0 / 5%);
  }
  .user .glyph { color: var(--term-accent); font-weight: 700; }
  .speaker { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; color: var(--term-accent); font-family: var(--sans, sans-serif); font-size: .8rem; font-weight: 700; }
  .speaker span { color: var(--term-dim); font-size: .7rem; font-weight: 400; }
  .user .user-message { color: var(--term-text); font-family: var(--sans, sans-serif); font-size: .9rem; font-weight: 400; line-height: 1.65; }
  @media(max-width: 550px) { .line.user { margin-left: 8px; padding: 12px 10px; } }

  .thinking .glyph {
    color: var(--term-dim);
  }

  .live-thought .glyph {
    color: var(--term-accent);
    animation: thought-pulse 1.6s ease-in-out infinite;
  }

  .thought-label {
    font-family: var(--sans, sans-serif);
    font-size: .8rem;
    font-weight: 600;
    letter-spacing: .01em;
  }

  /* A light sweep across the label signals live reasoning without flashing. */
  .shimmer {
    background: linear-gradient(90deg, var(--term-dim) 0%, var(--term-dim) 35%, var(--term-text) 50%, var(--term-dim) 65%, var(--term-dim) 100%);
    background-size: 250% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    animation: shimmer 2.2s linear infinite;
  }

  .thinking-dots {
    display: inline-flex;
    gap: 3px;
    margin-left: 6px;
    vertical-align: middle;
  }

  .thinking-dots i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--term-accent);
    animation: dot-bounce 1.2s ease-in-out infinite;
  }

  .thinking-dots i:nth-child(2) { animation-delay: .15s; }
  .thinking-dots i:nth-child(3) { animation-delay: .3s; }

  .thought-body {
    margin-top: 6px;
    padding-left: 1.5ch;
    border-left: 2px solid var(--term-line);
    color: var(--term-dim);
    font-size: .85rem;
  }


  @keyframes shimmer {
    from { background-position: 100% 0; }
    to { background-position: -150% 0; }
  }

  @keyframes dot-bounce {
    0%, 80%, 100% { opacity: .25; transform: translateY(0); }
    40% { opacity: 1; transform: translateY(-3px); }
  }

  @keyframes thought-pulse {
    50% { opacity: .35; }
  }

  @keyframes peek-in {
    from { opacity: 0; transform: translateY(2px); }
  }

  @media (prefers-reduced-motion: reduce) {
    .shimmer { animation: none; color: var(--term-text); background: none; }
    .thinking-dots i,
    .live-thought .glyph,
    .thought-peek { animation: none; }
  }

  .error,
  .error .glyph {
    color: var(--term-err);
  }

  .tool .glyph {
    color: var(--term-ok);
  }

  .cmd {
    display: flex;
    align-items: baseline;
    gap: 1ch;
    min-width: 0;
  }

  .cmd b {
    flex: none;
    color: var(--term-text);
  }


  .state {
    flex: none;
    font-size: 0.75rem;
  }

  .state.run {
    color: var(--term-accent);
  }

  .state.ok {
    color: var(--term-ok);
  }

  .state.err {
    color: var(--term-err);
  }
  .tool-summary {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: 4px 0;
  }

  .path-chip,
  .pattern {
    max-width: 100%;
    padding: 3px 8px;
    border: 1px solid var(--term-line);
    border-radius: 8px;
    background: var(--term-bg);
    color: var(--term-text);
    font: 0.78rem/1.5 var(--mono);
    overflow-wrap: anywhere;
  }

  .pattern {
    color: var(--term-accent);
  }

  .range {
    color: var(--term-dim);
    font-size: 0.75rem;
  }

  .question-list {
    margin: 4px 0;
    padding-left: 2ch;
  }

  .tool-values {
    display: grid;
    gap: 3px;
    margin: 4px 0;
    font-size: 0.78rem;
  }

  .tool-values > div {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 1ch;
  }

  .tool-values dt {
    color: var(--term-dim);
  }

  .tool-values dd {
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }

  .edit-snippet {
    margin: 4px 0;
  }

  .edit-patch { min-width: 0; margin: 6px 0; border: 1px solid var(--border); border-radius: 12px; background: var(--code-bg); }
  .edit-patch-title { display: flex; align-items: center; gap: 6px; padding: 7px 10px; border-radius: 11px 11px 0 0; background: var(--surface-2); color: var(--text-2); font: 650 .8rem var(--sans, sans-serif); }
  .edit-patch-scroll { overflow: auto; max-height: 30dvh; border-radius: 0 0 11px 11px; }
  .edit-patch pre { display: grid; width: max-content; min-width: 100%; margin: 0; padding: 4px 0; font: .8rem/1.6 var(--mono); white-space: pre; overflow-wrap: normal; }
  .edit-patch-line { display: block; padding: 0 10px; }
  .edit-patch-line.add { background: var(--diff-add); }
  .edit-patch-line.del { background: var(--diff-del); }
  .edit-patch p { margin: 8px 10px; color: var(--text-2); }

  .error-output {
    color: var(--term-err) !important;
    border-left-color: var(--term-err) !important;
  }


  /* Collapsible tool output and thinking. */
  details.out,
  details.thought {
    margin-top: 2px;
  }

  details summary {
    width: 100%;
    min-height: 44px;
    display: flex;
    align-items: center;
    padding: 10px 12px;
    border-radius: 6px;
    color: var(--term-dim);
    font-size: 0.75rem;
    cursor: pointer;
    list-style: none;
  }

  details summary::-webkit-details-marker {
    display: none;
  }

  details summary::before {
    content: '▸ ';
  }

  details[open] > summary::before {
    content: '▾ ';
  }

  details summary:hover {
    color: var(--term-text);
    background: var(--surface-2);
  }

  .out > pre,
  .out > div {
    max-height: 260px;
    overflow: auto;
    margin-top: 4px;
    padding-left: 1.5ch;
    border-left: 2px solid var(--term-line);
    color: var(--term-dim);
    scrollbar-width: thin;
  }

  .out > pre,
  .out :global(pre) {
    margin: 0;
    font: inherit;
    white-space: pre;
    overflow-wrap: normal;
  }


  /* ---------- Rendered Markdown (Pi's replies) ---------- */

  .md {
    font-family: var(--font);
    font-size: 0.92rem;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }

  .md :global(> :first-child) {
    margin-top: 0;
  }

  .md :global(> :last-child) {
    margin-bottom: 0;
  }

  .md :global(p),
  .md :global(ul),
  .md :global(ol),
  .md :global(blockquote),
  .md :global(table),
  .md :global(pre),
  .md :global(figure) {
    margin: 0 0 10px;
  }

  .md :global(h1),
  .md :global(h2),
  .md :global(h3),
  .md :global(h4) {
    margin: 14px 0 6px;
    font-size: 1rem;
    line-height: 1.3;
  }

  .md :global(h1) {
    font-size: 1.15rem;
  }

  .md :global(ul),
  .md :global(ol) {
    padding-left: 22px;
  }

  .md :global(a) {
    color: var(--accent-text);
  }

  .md :global(code) {
    padding: 1px 5px;
    border-radius: 6px;
    background: var(--surface-2);
    font-size: 0.85em;
  }

  /* Inline code naming a file or localhost server opens the bridge prompt. */
  .md :global(code.bridge-ref) {
    cursor: pointer;
    text-decoration: underline dotted;
    text-underline-offset: 3px;
    color: var(--accent-text);
  }

  .md :global(code.bridge-ref:hover),
  .md :global(code.bridge-ref:focus-visible) {
    background: var(--accent-soft, var(--surface-2));
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .md :global(pre),
  .out :global(pre) {
    overflow: auto;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    font-size: 0.8rem;
  }

  .md :global(pre code) {
    padding: 0;
    background: none;
  }

  .md :global(blockquote) {
    padding-left: 12px;
    border-left: 3px solid var(--accent-line);
    color: var(--text-2);
  }

  .md :global(table) {
    display: block;
    overflow-x: auto;
    border-collapse: collapse;
    font-size: 0.85rem;
  }

  .md :global(th),
  .md :global(td) {
    padding: 6px 10px;
    border: 1px solid var(--border);
  }

  .md :global(.mermaid-diagram) {
    overflow-x: auto;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface);
    text-align: center;
  }

  .md :global(.mermaid-diagram svg) {
    max-width: 100%;
    height: auto;
  }

  /* highlight.js tokens mapped to theme colors (works in both themes). */
  .term :global(.hljs-keyword),
  .term :global(.hljs-selector-tag),
  .term :global(.hljs-built_in),
  .term :global(.hljs-literal) {
    color: var(--accent-text);
  }

  .term :global(.hljs-string),
  .term :global(.hljs-attr),
  .term :global(.hljs-template-tag) {
    color: var(--ok);
  }

  .term :global(.hljs-number),
  .term :global(.hljs-symbol),
  .term :global(.hljs-variable) {
    color: var(--danger);
  }

  .term :global(.hljs-comment),
  .term :global(.hljs-quote) {
    color: var(--text-3);
    font-style: italic;
  }

  .term :global(.hljs-title),
  .term :global(.hljs-function),
  .term :global(.hljs-type),
  .term :global(.hljs-property) {
    color: var(--text);
    font-weight: 600;
  }

  .tag {
    display: inline-block;
    margin-bottom: 2px;
    padding: 0 6px;
    border: 1px solid var(--term-line);
    border-radius: 6px;
    color: var(--term-dim);
    font-size: 0.72rem;
  }

  .working {
    margin-top: 6px;
    color: var(--term-accent);
  }

  .cursor {
    display: inline-block;
    width: 0.6em;
    height: 1.1em;
    margin-left: 4px;
    vertical-align: text-bottom;
    background: var(--term-accent);
    animation: blink 1s steps(1) infinite;
  }

  @keyframes blink {
    50% {
      opacity: 0;
    }
  }

  .jump {
    position: absolute;
    left: 50%;
    bottom: 12px;
    translate: -50% 0;
    box-shadow: var(--shadow);
  }

  /* ---------- Files / plan ---------- */

  .pane {
    flex: 1;
    min-height: 0;
    display: grid;
    align-content: start;
    gap: 14px;
    padding: 16px;
  }

  .dropzone {
    justify-items: start;
    border-style: dashed;
    border-width: 1.5px;
    transition: border-color 150ms var(--ease), background-color 150ms var(--ease);
  }

  .dropzone.dragging {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .dropzone p {
    font-size: 0.85rem;
  }

  .pick {
    width: 100%;
    cursor: pointer;
  }

  .pick.disabled {
    opacity: 0.45;
    pointer-events: none;
  }

  .empty-icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .file-filter { display: grid; gap: 8px; margin-bottom: 16px; }
  .file-filter label, .file-filter span { font-size: 12px; }
  .file-filter input { min-height: 44px; }
  @media (max-width: 600px) {
    .file { flex-wrap: wrap; }
    .file .file-main { flex: 1 1 calc(100% - 40px); }
    .file .chips { flex-wrap: wrap; }
    .file > .btn { min-height: 44px; }
  }

  .file-list {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .file {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 8px 12px 14px;
    color: var(--text-3);
  }

  .file-main {
    display: grid;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }

  .file-main strong {
    color: var(--text);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .none {
    padding: 16px 20px;
    font-size: 0.9rem;
  }

  /* ---------- Changes ---------- */

  .changes {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .changes-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
  }
  .changes-bar .segmented { min-width: 0; }
  .changes-bar .segmented button { padding-inline: 10px; min-height: 44px; }
  .review-options { position: static; }
  .review-options > summary { list-style: none; min-height: 44px; padding-inline: 10px; }
  .review-options > summary::-webkit-details-marker { display: none; }
  .review-options > summary::before { display: none; }
  .review-options[open] > summary { background: var(--accent-soft); }
  .review-options-body { position: absolute; top: 62px; right: 8px; left: 8px; z-index: 5; display: grid; gap: 12px; max-height: min(420px, 55dvh); overflow: auto; padding: 16px; border: 1px solid var(--border-strong); border-radius: 16px; background: var(--surface); box-shadow: var(--clay-raised); }
  .scope-note, .diff-warning { margin: 0; color: var(--text-2); font-size: .75rem; line-height: 1.5; }
  .diff-warning { color: var(--warning, var(--text-2)); }
  .filter-active { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }

  .refresh {
    margin-left: auto;
  }

  .plus { color: var(--ok); }
  .minus { color: var(--danger); }

  .diff {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    background: var(--code-bg);
  }

  .worktree-bar { display: grid; gap: 6px; min-width: 0; }
  .worktree-bar label { color: var(--text-2); font-size: 0.75rem; }
  .worktree-bar select { width: 100%; min-width: 0; min-height: 44px; }
  .new-file { color: var(--accent-text); }
  .diff-filter { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
  .diff-filter input { width: 100%; min-width: 0; min-height: 44px; }
  .diff-overview { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--surface-2); }
  .diff-overview .diff-filter { flex: 1 1 11rem; }
  .diff-count { flex: none; color: var(--text-2); font-size: 0.75rem; font-variant-numeric: tabular-nums; }
  .diff-total, .diff-delta { display: flex; align-items: center; gap: 10px; margin: 0; }
  .diff-delta { padding: 3px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
  .diff-navigation { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
  .diff-navigation select { flex: 1; width: 0; min-width: 0; min-height: 44px; }
  .diff-navigation button { flex: none; min-width: 44px; min-height: 44px; }
  .diff-file { margin: 12px; min-width: 0; overflow: hidden; border: 1px solid var(--border-strong); border-radius: 12px; background: var(--surface); }
  .diff-file + .diff-file { margin-top: 20px; }
  .diff-file-head { display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 12px; border-bottom: 1px solid var(--border-strong); background: var(--surface-2); cursor: pointer; list-style: none; }
  .diff-file-head::-webkit-details-marker { display: none; }
  .diff-file-head:hover { background: var(--surface-3); }
  .diff-file[open] :global(.diff-caret) { rotate: 90deg; }
  .diff-label { flex: 1; min-width: 0; }
  .diff-label strong { display: flex; align-items: center; gap: 8px; font-size: 0.85rem; }
  .diff-label strong :global(svg) { flex: none; color: var(--accent-text); }
  .diff-file-head code { overflow-wrap: anywhere; white-space: normal; }
  .diff-rename { display: block; margin-top: 4px; color: var(--text-3); font-size: 0.75rem; }
  .file-change-counts { display: flex; gap: 6px; flex: none; }
  .diff-code { min-width: 0; }
  .diff pre { margin: 0; padding: 10px 0; width: max-content; min-width: 100%; font-size: 0.8rem; line-height: 1.55; }

  .diff pre > .diff-line {
    display: grid;
    grid-template-columns: 4ch 4ch minmax(max-content, 1fr);
    min-height: 1.55em;
    white-space: pre;
  }
  .diff-line-number { position: sticky; left: 0; display: block; padding: 0 6px; border-right: 1px solid var(--border); background: var(--surface-2); color: var(--text-3); text-align: right; user-select: none; }
  .diff-line-text { padding: 0 12px; white-space: pre; }
  .diff-line.hunk { position: sticky; left: 0; display: block; padding: 2px 12px; background: var(--surface-3); color: var(--accent-text); }
  .diff-line.file-header { padding: 0 12px; color: var(--text-2); }

  .diff .add {
    background: var(--diff-add);
    color: var(--ok);
  }

  .diff .del {
    background: var(--diff-del);
    color: var(--danger);
  }

  .diff .hunk {
    color: var(--accent-text);
  }

  .diff .file-header {
    color: var(--text);
    font-weight: 700;
  }

  .composer {
    flex: none;
    min-width: 0;
    display: grid;
    gap: 6px;
    padding: 8px;
    border: 1px solid var(--term-line);
    border-radius: 18px;
    background: var(--surface);
    box-shadow: var(--clay-soft);
  }
  .composer:focus-within {
    border-color: var(--accent-line);
    box-shadow: var(--clay-soft), 0 0 0 2px var(--accent-soft);
  }
  .ask-pill {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 0 14px;
    border: 1px solid var(--accent-line);
    border-radius: 14px;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-weight: 600;
    text-align: left;
  }
  .ask-pill span:first-of-type { flex: 1; }
  .prompt-row { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-width: 0; position: relative; }
  .slash-button span { font-weight: 750; color: var(--accent-text); }
  .sent-slash, .composer-command { color: var(--accent-text); font-weight: 700; }
  .composer-command { justify-self: start; margin: 4px 6px 0; padding: 3px 8px; max-width: calc(100% - 12px); overflow-wrap: anywhere; border-radius: 8px; background: var(--accent-soft); font-size: .8rem; }
  .file-source { width: fit-content; margin-bottom: 10px; }
  .slash-picker { position: absolute; bottom: calc(100% + 12px); left: 0; right: 0; max-height: min(330px, 40dvh); overflow: auto; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 18px; box-shadow: var(--clay-raised); z-index: 10; padding: 7px; }
  .slash-picker button { display: grid; gap: 5px; width: 100%; padding: 12px; min-height: 44px; text-align: left; background: transparent; border: 0; border-radius: 12px; color: var(--text); }
  .slash-picker [aria-selected='true'] button, .slash-picker button:hover { background: var(--accent-soft); }
  .slash-command { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; font-size: .9rem; }
  .slash-command strong { min-width: 0; overflow-wrap: anywhere; }
  .slash-command :global(svg) { flex: none; color: var(--accent-text); }
  .slash-kind { margin-left: auto; font-size: .64rem; color: var(--text-2); background: var(--surface-2); padding: 3px 7px; border-radius: 7px; }
  .slash-picker small { color: var(--text-2); font-size: .8rem; line-height: 1.45; overflow-wrap: anywhere; }
  @media (max-height: 560px) {
    .slash-picker { position: static; max-height: min(132px, 26dvh); }
  }
  .prompt-row textarea {
    width: 100%;
    min-width: 0;
    min-height: 42px;
    max-height: min(180px, 24dvh);
    padding: 10px 10px 6px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--surface-2);
    box-shadow: var(--clay-pressed);
    color: var(--term-text);
    caret-color: var(--term-accent);
    font: 1rem/1.4 var(--font);
    resize: none;
    overflow-y: auto;
  }
  .prompt-row textarea::placeholder { color: var(--term-dim); }
  .composer-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
  .mode-switch { padding: 2px; border-radius: 12px; }
  .mode-switch button { display: flex; align-items: center; gap: 4px; min-width: 44px; min-height: 44px; padding: 0 10px; font-size: 0.8rem; }
  .composer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
  .slash-button { flex: none; min-width: 44px; min-height: 44px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .attach { flex: none; width: 48px; min-width: 48px; min-height: 48px; padding: 0; border: 1px solid var(--border); border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .send { width: 100%; min-height: 48px; gap: 8px; padding: 0 16px; border-radius: 14px; font-weight: 700; }
  .selected-attachments { display: flex; gap: 8px; min-width: 0; max-height: 144px; margin: 0; padding: 4px 2px; overflow: auto; list-style: none; }
  .attachment-card { display: flex; align-items: flex-start; gap: 8px; flex: 0 0 230px; min-width: 0; padding: 8px; border: 1px solid var(--border); border-radius: 14px; background: var(--surface-2); box-shadow: var(--clay-soft); }
  .attachment-card.invalid { border-color: var(--danger); background: var(--danger-soft); }
  .attachment-preview, .attachment-icon { flex: none; width: 42px; height: 42px; border-radius: 10px; object-fit: cover; background: var(--surface); }
  .attachment-icon { display: grid; place-items: center; color: var(--accent-text); }
  .attachment-copy { flex: 1; min-width: 0; display: grid; gap: 3px; }
  .attachment-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.78rem; }
  .attachment-copy > span { color: var(--text-3); font-size: 0.7rem; }
  .attachment-error { margin: 0; color: var(--danger); font-size: 0.75rem; overflow-wrap: anywhere; }
  .attachment-preview-note { margin: 0; color: var(--text-2); font-size: 0.75rem; }
  .attachment-remove { flex: none; min-width: 44px; min-height: 44px; width: 44px; padding: 0; border-radius: 12px; background: var(--surface); box-shadow: var(--clay-soft); }
  .composer-notice { margin: 0; padding: 0 6px; color: var(--text-2); font-size: 0.75rem; }
  .upload-errors { margin: 0; padding: 10px; list-style: none; border: 1px solid var(--danger); border-radius: 14px; color: var(--danger); background: var(--danger-soft); font-size: 0.8rem; }
  .upload-errors li { overflow-wrap: anywhere; }
  .upload-errors button { margin-left: 8px; }
  .toggle { display: inline-flex; align-items: center; gap: 5px; min-height: 44px; color: var(--text-2); font-size: 0.8rem; cursor: pointer; white-space: nowrap; }
  .toggle input { position: absolute; opacity: 0; width: 1px; height: 1px; }
  .track { position: relative; width: 30px; height: 18px; border-radius: 999px; background: var(--surface-3); box-shadow: var(--clay-pressed); }
  .track::after { content: ''; position: absolute; top: 3px; left: 3px; width: 12px; height: 12px; border-radius: 50%; background: var(--text-3); }
  .toggle input:checked + .track { background: var(--accent); }
  .toggle input:checked + .track::after { translate: 12px 0; background: var(--accent-ink); }
  .toggle input:focus-visible + .track { outline: 2px solid var(--accent); outline-offset: 2px; }
  .ended { display: flex; gap: 1ch; margin: 0; padding: 8px; color: var(--term-dim); font: 0.85rem var(--mono); }
  .ended .glyph { color: var(--term-err); }
  @media (max-width: 900px) {
    .detail { padding: 4px 8px 8px; gap: 4px; }
    .reviewing > .head { display: none; }
    .reviewing .accessory-head { min-height: 44px; }
    .diff-file { margin: 6px; border-radius: 10px; }
    .diff-file-head { padding: 8px; gap: 6px; align-items: flex-start; }
    .diff-file-head code { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .diff-label strong { font-size: .75rem; }
    .file-change-counts { gap: 4px; }
    .file-change-counts .chip { padding: 3px 5px; font-size: .65rem; box-shadow: none; }
    .diff-navigation { padding: 6px; }
    .changes-bar { padding-inline: 6px; }
    .review-options > summary > span:not(.filter-active) { display: none; }
    .diff pre > span { padding-inline: 12px; }
    .title { font-size: 0.98rem; }
    .title button { padding: 0 2px; }
    .head { gap: 8px; }
    .panel { gap: 6px; }
    .body { border-radius: 16px; box-shadow: var(--clay-soft); }
    .feed { padding: 12px; font-size: 0.8rem; }
    .line time { display: none; }
    .line { grid-template-columns: 1.4ch minmax(0, 1fr); }
  }
  @media (max-width: 380px) {
    .mode-switch button { padding: 0 7px; }
    .toggle { gap: 4px; font-size: 0.75rem; }
    .track { width: 24px; height: 16px; }
    .track::after { width: 10px; height: 10px; }
    .toggle input:checked + .track::after { translate: 8px 0; }
  }
  .nested-calls { margin-top: 4px; min-width: 0; }
  .nested-calls > summary { cursor: pointer; color: var(--text-3); font-size: 12px; }
  .nested-calls ol { margin: 4px 0 0; padding-left: 8px; border-left: 1px solid var(--border); list-style: none; }
  .tool-progress { max-height: 8em; overflow: auto; color: var(--text-2); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>

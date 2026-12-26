import { tick, untrack } from 'svelte';
import { companion } from '../companion.svelte.ts';
import type ModelPicker from '../ModelPicker.svelte';
import { errorMessage, toasts } from '../toast.svelte.ts';
import { attachmentPrompt } from '../attachments.ts';
import { hasOutboxCapacity, OUTBOX_FULL, restoreToDraft, type PendingMessage } from '../outbox.ts';
import { matchingSlashCommands, slashToken } from '../slash-commands.ts';
import type { ViewerSet } from '../ImageViewer.svelte';
import { filePreviewKind, type PreviewTarget } from '../artifact-preview.ts';
import { delivery, type FileChangeDetail } from './conversation.ts';
import { Uploads } from './uploads.svelte.ts';

export type Panel = 'activity' | 'files' | 'changes';

export class Workspace {
  readonly id: string;
  session = $derived.by(() => companion.session(this.id));
  ended = $derived(this.session?.status === 'stopped');
  reconnecting = $derived(this.session?.status === 'reconnecting');
  active = $derived(this.session?.status === 'active');
  readOnly = $derived(Boolean(this.session?.readOnly || this.session?.automationId));
  feed = $derived.by(() => companion.activity[this.id] ?? []);
  files = $derived.by(() => companion.files[this.id] ?? []);
  asks = $derived.by(() => companion.asks[this.id] ?? []);
  pending = $derived(companion.outbox.filter(item => item.sessionId === this.id));
  askOpen = $state(false);
  preview = $state<PreviewTarget | null>(null);
  /** Pictures open in the full-screen viewer. */
  images = $state.raw<ViewerSet | null>(null);
  fileChange = $state.raw<FileChangeDetail | null>(null);
  tab = $state<Panel>('activity');
  loading = $state(true);
  historyError = $state('');
  filesLoading = $state(false);
  filesError = $state('');
  uploads = new Uploads();
  private disposed = false;
  private onSend?: () => void;

  constructor(id: string, onSend?: () => void) {
    this.id = id;
    this.onSend = onSend;
    $effect(() => {
      untrack(() => {
        void this.load();
        if (this.session && !this.ended && !this.readOnly) void this.refreshFiles();
      });
      return () => {
        this.disposed = true;
        this.uploads.reset();
      };
    });
    let previousConnection = companion.connection;
    $effect(() => {
      const connection = companion.connection;
      const reconnected = previousConnection !== 'online' && connection === 'online';
      previousConnection = connection;
      if (reconnected && untrack(() => Boolean(this.historyError))) untrack(() => void this.load());
    });
    $effect(() => {
      if (!this.active) this.stopping = false;
    });
    $effect(() => {
      if (this.readOnly) this.tab = 'activity';
      if (!this.ended && (this.session || companion.connection !== 'online')) return;
      if (!this.uploads.items.length) return;
      this.uploads.reset();
      toasts.show('Session ended or is no longer shared. Draft attachments were cleared; message text was kept.', 'info');
    });
  }

  async load() {
    this.loading = true;
    this.historyError = '';
    try { await companion.loadActivity(this.id); }
    catch (error) { this.historyError = errorMessage(error); }
    finally { this.loading = false; }
  }

  async refreshFiles() {
    if (this.filesLoading || this.readOnly) return;
    this.filesLoading = true;
    this.filesError = '';
    try { await companion.refreshFiles(this.id); }
    catch (error) { this.filesError = errorMessage(error); }
    finally { this.filesLoading = false; }
  }

  /** Pictures open in the full-screen viewer; everything else in the preview dialog. */
  open(target: PreviewTarget) {
    if (target.kind !== 'file' || filePreviewKind(target.file) !== 'image') {
      this.preview = target;
      return;
    }
    this.preview = null;
    this.images = { items: [target.file], index: 0 };
  }

  previewFiles = async () => {
    await companion.refreshFiles(this.id);
    return this.files;
  };

  upload(files?: FileList | File[] | null) {
    if (!files || !this.session || this.readOnly || this.ended || this.reconnecting) return;
    void this.uploads.add(this.id, files);
  }

  modelPicker = $state.raw<ModelPicker>();
  changing = $state(false);
  compacting = $state(false);
  reloading = $state(false);
  /** Stop was pressed and Pi has not settled yet. */
  stopping = $state(false);
  idle = $derived(!this.readOnly && this.session?.status === 'idle' && !this.session.compacting && companion.connection === 'online');
  modelSupported = $derived(Boolean(this.session?.commands?.some(c => c.name === 'model' && c.source === 'native')));
  canChange = $derived(this.idle && this.modelSupported && !this.changing);
  compactSupported = $derived(this.session?.commands?.some(c => c.name === 'compact' && c.source === 'native'));
  canCompact = $derived(this.idle && this.compactSupported && !this.compacting);

  reloadSupported = $derived(this.session?.commands?.some(c => c.name === 'reload' && c.source === 'native'));
  canReload = $derived(this.idle && this.reloadSupported && !this.reloading);

  async stop() {
    if (!this.active || this.readOnly) return;
    this.stopping = true;
    const result = await companion.submitCommand(this.id, { type: 'abort' });
    if (this.disposed || result.status === 'accepted') return;
    this.stopping = false;
    // The turn can end by itself just before the stop arrives; that is what was asked for.
    if (this.active) toasts.show(result.message ?? 'Pi did not confirm the stop. Try again.', 'error');
  }

  async reload() {
    if (!this.canReload) return;
    this.reloading = true;
    try {
      const result = await companion.submitCommand(this.id, { type: 'reload' });
      if (this.disposed) return;
      if (result.status !== 'accepted') toasts.show(result.message ?? 'Could not confirm the reload. Check Activity.', 'error');
      else toasts.show('Reloading the Pi session…', 'info');
    } finally { this.reloading = false; }
  }

  async compact() {
    if (!this.canCompact) return;
    this.compacting = true;
    try {
      const result = await companion.submitCommand(this.id, { type: 'compact' });
      if (this.disposed) return;
      if (result.status !== 'accepted') toasts.show(result.message ?? 'Could not confirm compaction. Check Activity.', 'error');
      else this.tab = 'activity';
    } finally { this.compacting = false; }
  }

  async select(command: { type: 'model_select'; modelId: string } | { type: 'effort_select'; level: string }, fromComposer = false) {
    if (!this.canChange) {
      toasts.show('Pi must be connected and idle to change models.', 'error');
      return;
    }
    const sent = this.prompt;
    this.changing = true;
    try {
      const result = await companion.submitCommand(this.id, command);
      if (this.disposed) return;
      if (result.status !== 'accepted') {
        toasts.show(result.message ?? 'Could not confirm the change.', 'error');
        return;
      }
      if (command.type === 'model_select') {
        this.modelPicker?.close();
        if (fromComposer && sent === this.prompt) this.prompt = '';
        toasts.show(result.message ?? 'Model changed.', 'success');
      } else toasts.show(result.message ?? 'Thinking effort changed.', 'success');
    } finally { this.changing = false; }
  }

  prompt = $state('');
  input = $state<HTMLTextAreaElement>();
  /** While Pi works, a message steers the current turn, as Enter does in the terminal. */
  steer = $state(true);
  mode = $state<'auto' | 'plan'>('auto');
  submitting = $state(false);
  action = $derived(delivery(this.mode, this.active, this.steer));
  canSend = $derived(Boolean(this.session) && !this.submitting && !this.readOnly && !this.ended && !this.reconnecting && !this.session?.compacting && !this.uploads.busy && !this.uploads.invalid && (this.mode === 'plan' || Boolean(this.prompt.trim()) || this.uploads.ready.length > 0));
  disabled = $derived(!this.canSend || companion.connection !== 'online');
  slashIndex = $state(0);
  dismissed = $state(false);
  matches = $derived.by(() => {
    if (this.readOnly || this.ended || this.mode !== 'auto' || this.dismissed) return [];
    return matchingSlashCommands(this.prompt, this.session?.commands ?? []);
  });
  chosen = $derived(this.session?.commands?.find(command => '/' + command.name === slashToken(this.prompt)?.token));
  index = $derived(Math.min(this.slashIndex, Math.max(0, this.matches.length - 1)));
  option = $derived.by(() => {
    if (this.matches.length) return 'slash-option-' + this.index;
  });
  suggestions = $derived.by(() => {
    if (this.matches.length) return 'slash-suggestions';
  });
  canBrowse = $derived(!this.prompt.trim() || /^\s*\/[^\s]*$/.test(this.prompt));

  edit(item: PendingMessage) {
    this.prompt = restoreToDraft(this.prompt, item.text);
    companion.dismissMessage(item.id);
    this.input?.focus();
  }

  resetSlash() {
    this.slashIndex = 0;
    this.dismissed = false;
  }

  browse() {
    if (!this.canBrowse) return;
    this.mode = 'auto';
    this.prompt = this.prompt.trim() || '/';
    this.resetSlash();
    this.input?.focus();
  }

  choose(name: string) {
    this.input?.focus();
    if (name === 'model' && this.modelSupported) {
      this.prompt = '';
      this.modelPicker?.open();
      return;
    }
    this.prompt = '/' + name + ' ';
    this.resetSlash();
  }

  key(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (this.matches.length) {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.dismissed = true;
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        let delta = 1;
        if (event.key === 'ArrowUp') delta = -1;
        this.slashIndex = (this.index + delta + this.matches.length) % this.matches.length;
        void tick().then(() => document.getElementById(this.option ?? '')?.scrollIntoView({ block: 'nearest' }));
        return;
      }
      if (!event.shiftKey && (event.key === 'Tab' || event.key === 'Enter')) {
        event.preventDefault();
        this.choose(this.matches[this.index].name);
        return;
      }
    }
    const touch = matchMedia('(pointer: coarse)').matches;
    if (event.key === 'Enter' && ((!touch && !event.shiftKey) || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void this.submit();
    }
  }

  async submit() {
    const slash = slashToken(this.prompt);
    if (this.mode === 'auto' && slash?.token.toLowerCase() === '/model' && this.modelSupported && !this.readOnly && !this.ended) {
      const modelId = slash.rest.trim();
      if (modelId) await this.select({ type: 'model_select', modelId }, true);
      else this.choose('model');
      return;
    }
    if (!this.canSend) return;
    if (companion.connection !== 'online') {
      toasts.show('Not connected. Your draft is still here.', 'error');
      return;
    }
    const sent = this.prompt;
    const items = this.uploads.items;
    const text = attachmentPrompt(sent, this.uploads.ready);
    const as = this.action.as;
    if (as === 'plan') {
      if (!await this.plan(text)) return;
    } else {
      if (!text) return;
      if (!hasOutboxCapacity(companion.outbox)) {
        toasts.show(OUTBOX_FULL, 'error');
        return;
      }
      if (!companion.sendMessage(this.id, text, as)) {
        let message = 'Not connected. Your draft is still here.';
        if (!hasOutboxCapacity(companion.outbox)) message = OUTBOX_FULL;
        toasts.show(message, 'error');
        return;
      }
    }
    if (sent === this.prompt) this.prompt = '';
    this.uploads.remove(items);
    this.onSend?.();
  }

  private async plan(text: string) {
    this.submitting = true;
    try {
      const result = await companion.submitCommand(this.id, { type: 'plan', text });
      if (this.disposed) return false;
      if (result.status !== 'accepted') {
        let fallback = 'Pi could not accept the request. Your draft is still here.';
        if (result.status === 'unknown') fallback = 'Pi did not confirm receipt. Your draft is still here. Check Activity before retrying.';
        toasts.show(result.message ?? fallback, 'error');
        return false;
      }
      toasts.show('Plan command sent to Pi.', 'success');
      return true;
    } finally { this.submitting = false; }
  }
}

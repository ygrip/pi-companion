import { tick, untrack } from 'svelte';
import { companion, type DiffRequestOptions } from '../companion.svelte.ts';
import type { Diff, GitWorktree } from '../types.ts';
import { filterChangedFiles } from '../diff.ts';
import { completedTools, navigationIndex, selection, summarize, totals, validateReply, viewOf,
  type Part, type Results, type Row, type Scope, type View } from './review.ts';

export class Review {
  scope = $state<Scope>('worktree');
  committed = $state(false);
  worktree = $state<string>();
  trees = $state.raw<GitWorktree[]>([]);
  results = $state.raw<Results>({});
  busy = $state(false);
  dirty = $state(false);
  query = $state('');
  detail = $state(false);
  lineLimit = $state(500);
  selected = $state<Pick<Row, 'id' | 'path'>>();
  summary = $derived(summarize(this.results, this.committed));
  rows = $derived(filterChangedFiles(this.summary.rows, this.query));
  current = $derived(selection(this.rows, this.selected));
  position = $derived(this.rows.findIndex(row => row.id === this.current?.id));
  totals = $derived(totals(this.summary.rows));
  view = $derived(viewOf(this.scope, this.committed));
  private currentId = $derived(this.current?.id);
  completed = $derived.by(() => completedTools(companion.activity[this.sessionId()] ?? []));
  online = $derived.by(() => companion.connection === 'online' && this.enabled());
  private timer?: ReturnType<typeof setTimeout>;
  private parts: Part[] = [];
  private pending: Results = {};
  private reveal?: Pick<Row, 'part' | 'path'>;
  private sessionId: () => string;
  private enabled: () => boolean;

  constructor(sessionId: () => string, enabled: () => boolean) {
    this.sessionId = sessionId;
    this.enabled = enabled;
    $effect(() => {
      if (!this.online) return;
      untrack(() => this.refresh());
      const poll = setInterval(() => {
        if (!document.hidden && !this.busy) this.refresh();
      }, 30_000);
      window.addEventListener('focus', this.schedule);
      document.addEventListener('visibilitychange', this.schedule);
      return () => {
        clearInterval(poll);
        clearTimeout(this.timer);
        window.removeEventListener('focus', this.schedule);
        document.removeEventListener('visibilitychange', this.schedule);
        this.busy = false;
        this.reveal = undefined;
      };
    });
    $effect(() => {
      const reply = companion.diffs[this.sessionId()];
      if (reply && !reply.loading) untrack(() => this.receive(reply));
    });
    $effect(() => {
      if (this.currentId) this.lineLimit = 500;
    });
    let previous: string | undefined;
    $effect(() => {
      const completed = this.completed;
      if (previous !== undefined && previous !== completed) untrack(this.schedule);
      previous = completed;
    });
  }

  private schedule = () => {
    if (!this.online || document.hidden) return;
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.busy) this.refresh();
    }, 450);
  };

  change(scope: Scope, tree: string | undefined, committed: boolean) {
    if (!this.online) return;
    if (this.scope === scope && this.worktree === tree && this.committed === committed) return;
    this.scope = scope;
    this.worktree = tree;
    this.committed = committed;
    this.results = {};
    this.detail = false;
    this.refresh();
  }

  show(view: View) {
    let scope: Scope = 'worktree';
    if (view === 'session') scope = 'session';
    this.change(scope, this.worktree, view === 'committed');
  }

  /** Move to the previous or next file without going back to the list. */
  step(delta: number) {
    const next = this.rows[this.position + delta];
    if (next) this.selected = { id: next.id, path: next.path };
  }

  confirmPreview(file: Row) {
    if (file.entry?.omitted !== 'confirm' || this.busy || !this.online || file !== this.current) return;
    if (!window.confirm(`This preview may expose secrets. Reveal only ${file.path} for this review?`)) return;
    this.refresh({ part: file.part, path: file.path });
  }

  // The bridge has one latest-request slot per session. Serialize comparisons and
  // publish them together so a refresh never temporarily unmounts the selected file.
  refresh(reveal?: Pick<Row, 'part' | 'path'>) {
    if (!this.online) return;
    clearTimeout(this.timer);
    this.dirty = false;
    this.busy = true;
    this.reveal = reveal;
    this.parts = ['Unstaged', 'Staged'];
    if (this.committed) this.parts.push('Committed');
    this.pending = {};
    this.requestNext();
  }

  private requestNext() {
    const part = this.parts[0];
    if (!part) {
      if (this.current && !this.query) this.selected = { id: this.current.id, path: this.current.path };
      this.results = this.pending;
      const latest = this.summary.latest;
      if (latest) this.trees = latest.worktrees ?? [];
      this.busy = false;
      this.reveal = undefined;
      if (!this.current) this.detail = false;
      if (this.dirty) this.schedule();
      return;
    }
    const options: DiffRequestOptions = {};
    if (part === 'Committed') options.committed = true;
    if (this.reveal?.part === part) options.reveal = this.reveal.path;
    if (!companion.requestDiff(this.sessionId(), part === 'Staged', this.worktree, this.scope, options)) {
      this.pending[part] = { at: Date.now(), staged: part === 'Staged', text: '', error: 'Not connected.' };
      this.parts = [];
      this.requestNext();
    }
  }

  private receive(reply: Diff) {
    const part = this.parts[0];
    if (!this.busy || !part || !this.online) return;
    const error = validateReply(reply, part, this.scope, this.worktree);
    if (error) {
      this.pending[part] = { ...reply, error };
    } else {
      this.worktree = reply.worktree;
      this.pending[part] = reply;
    }
    this.parts.shift();
    this.requestNext();
  }

  async open(row: Row, root: HTMLElement) {
    this.selected = { id: row.id, path: row.path };
    this.detail = true;
    await tick();
    const back = root.querySelector<HTMLButtonElement>('[data-back]');
    if (back?.offsetWidth) back.focus();
  }

  async back(root: HTMLElement) {
    this.detail = false;
    await tick();
    root.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
  }

  navigate(event: KeyboardEvent, row: Row, root: HTMLElement) {
    const index = navigationIndex(event.key, this.rows.indexOf(row), this.rows.length);
    if (index === undefined) return;
    event.preventDefault();
    const next = this.rows[index];
    this.selected = { id: next.id, path: next.path };
    root.querySelectorAll<HTMLButtonElement>('[data-file]')[index]?.focus();
  }
}

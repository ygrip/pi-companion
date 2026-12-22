import { companion } from '../companion.svelte.ts';
import { errorMessage, toasts } from '../toast.svelte.ts';
import type { TempFile } from '../types.ts';
import type { Workspace } from './workspace.svelte.ts';

export class SharedFiles {
  filter = $state('');
  source = $state<'all' | 'agent' | 'user'>('all');
  dragging = $state(false);
  downloading = $state<string[]>([]);
  readonly sources = { agent: 'Agent', user: 'You' };
  private workspace: () => Workspace;
  private chat = $derived.by(() => this.workspace());
  blocked = $derived(this.chat.ended || this.chat.reconnecting || this.chat.uploads.blocked || this.chat.uploads.busy);
  visible = $derived.by(() => {
    const search = this.filter.trim().toLocaleLowerCase();
    return this.chat.files.filter(file => (this.source === 'all' || file.source === this.source) && file.name.toLocaleLowerCase().includes(search));
  });

  constructor(workspace: () => Workspace) {
    this.workspace = workspace;
  }

  async download(file: TempFile) {
    this.downloading = [...this.downloading, file.id];
    try { await companion.downloadFile(this.chat.id, file); }
    catch (error) { toasts.show(errorMessage(error), 'error'); }
    finally { this.downloading = this.downloading.filter(id => id !== file.id); }
  }

  async remove(file: TempFile) {
    const chat = this.chat;
    if (chat.readOnly) return;
    try {
      await companion.removeFile(chat.id, file.id);
      chat.uploads.remove(chat.uploads.items.filter(item => item.uploaded?.id === file.id));
      toasts.show(file.name + ' removed.');
    } catch (error) { toasts.show(errorMessage(error), 'error'); }
  }

  drag = (event: DragEvent) => {
    event.preventDefault();
    this.dragging = !this.blocked;
    if (!event.dataTransfer) return;
    if (this.blocked) event.dataTransfer.dropEffect = 'none';
    else event.dataTransfer.dropEffect = 'copy';
  };

  drop = (event: DragEvent) => {
    event.preventDefault();
    this.dragging = false;
    if (!this.blocked) this.chat.upload(event.dataTransfer?.files);
  };
}

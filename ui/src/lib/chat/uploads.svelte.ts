import { companion } from '../companion.svelte.ts';
import { canPreviewAttachment, validateAttachment } from '../attachments.ts';
import { errorMessage } from '../toast.svelte.ts';
import type { TempFile } from '../types.ts';

export type Attachment = {
  key: number;
  file: File;
  preview?: string;
  previewUnavailable?: boolean;
  status: 'uploading' | 'ready' | 'error';
  error?: string;
  uploaded?: TempFile;
};

export class Uploads {
  items = $state.raw<Attachment[]>([]);
  busy = $derived(this.items.some(item => item.status === 'uploading'));
  invalid = $derived(this.items.some(item => item.status === 'error'));
  blocked = $derived(companion.connection === 'disconnected' || companion.connection === 'revoked');
  ready = $derived(this.items.flatMap(item => {
    if (item.uploaded && item.status === 'ready') return [item.uploaded];
    return [];
  }));
  picker = $state<HTMLInputElement>();
  private key = 0;
  private generation = 0;

  private update(key: number, patch: Partial<Attachment>) {
    this.items = this.items.map(item => {
      if (item.key !== key) return item;
      return { ...item, ...patch };
    });
  }

  unavailable(item: Attachment) {
    if (item.preview) URL.revokeObjectURL(item.preview);
    this.update(item.key, { preview: '', previewUnavailable: true });
  }

  remove(items: Attachment[]) {
    const keys = new Set(items.map(item => item.key));
    this.items = this.items.filter(item => {
      if (!keys.has(item.key)) return true;
      if (item.preview) URL.revokeObjectURL(item.preview);
      return false;
    });
  }

  reset() {
    this.generation++;
    this.remove(this.items);
  }

  async add(id: string, files: FileList | File[]) {
    const generation = this.generation;
    const items: Attachment[] = Array.from(files, file => ({ key: ++this.key, file, status: 'uploading' }));
    this.items = [...this.items, ...items];
    if (this.picker) this.picker.value = '';
    let policyError = '';
    try { await companion.refreshUploadPolicy(); }
    catch (error) { policyError = errorMessage(error); }
    for (const item of items) {
      if (generation !== this.generation) return;
      try {
        const message = policyError || validateAttachment(item.file, companion.uploadPolicy);
        if (message) throw new Error(message);
        if (this.blocked) throw new Error('Reconnect to your workspace before attaching files.');
        await this.preview(item);
        if (generation !== this.generation) return;
        const uploaded = await companion.upload(id, item.file);
        if (generation === this.generation) this.update(item.key, { status: 'ready', uploaded });
      } catch (error) {
        if (generation === this.generation) this.update(item.key, { status: 'error', error: errorMessage(error) });
      }
    }
  }

  private async preview(item: Attachment) {
    if (!canPreviewAttachment(item.file)) return;
    this.update(item.key, { preview: URL.createObjectURL(item.file) });
    if (typeof createImageBitmap !== 'function') return;
    try { (await createImageBitmap(item.file)).close(); }
    catch { throw new Error('This image could not be read. Choose a valid image file and try again.'); }
  }
}

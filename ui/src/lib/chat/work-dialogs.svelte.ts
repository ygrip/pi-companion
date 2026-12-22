import { tick } from 'svelte';
import { companion } from '../companion.svelte.ts';
import type { WorkItem } from './work.ts';

export class WorkDialogsState {
  backgroundDialog = $state<HTMLDialogElement>();
  backgroundDetailDialog = $state<HTMLDialogElement>();
  taskDialog = $state<HTMLDialogElement>();
  backgroundTab = $state<'active' | 'stopped'>('active');
  backgroundNow = $state(Date.now());
  private open = $state(false);
  selected = $state<Pick<WorkItem, 'kind' | 'id'>>();

  constructor() {
    $effect(() => {
      if (!this.open || companion.connection !== 'online') return;
      this.backgroundNow = Date.now();
      const timer = setInterval(() => this.backgroundNow = Date.now(), 1000);
      return () => clearInterval(timer);
    });
  }

  openBackground() {
    this.open = true;
    this.backgroundDialog?.showModal();
  }

  closeBackground = () => {
    this.backgroundDetailDialog?.close();
    this.open = false;
    this.selected = undefined;
  };

  async openBackgroundDetail(item: WorkItem) {
    this.selected = { kind: item.kind, id: item.id };
    await tick();
    if (this.backgroundDialog?.open && this.selected) this.backgroundDetailDialog?.showModal();
  }
}

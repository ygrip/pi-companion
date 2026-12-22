import { createRequestFence } from './automation-drafts.ts';
import { companion } from './companion.svelte.ts';
import { errorMessage } from './toast.svelte.ts';

/** Each endpoint refreshes independently. A reconnect must not unmount an open draft. */
export function automationResource<T>(path: () => string, interval = 5000, complete?: (value: T) => boolean) {
  const fence = createRequestFence();
  let value = $state.raw<T>();
  let error = $state('');
  let currentPath = '';

  function replace(next: T) {
    fence.supersede();
    value = next;
    error = '';
  }

  async function refresh() {
    const url = path();
    const ticket = fence.begin();
    try {
      const result = await companion.request<T>(url);
      if (url !== path() || !fence.accept(ticket)) return;
      value = result;
      error = '';
    } catch (cause) {
      if (url === path() && fence.accept(ticket)) error = errorMessage(cause);
    }
  }

  $effect(() => {
    const url = path();
    if (currentPath !== url) {
      currentPath = url;
      value = undefined;
      error = '';
    }
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (value && !error && complete?.(value)) return;
      void refresh();
    }, interval);
    return () => { clearInterval(timer); fence.supersede(); };
  });
  return { get value() { return value; }, get error() { return error; }, replace, refresh };
}

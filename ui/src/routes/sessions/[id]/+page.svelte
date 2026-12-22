<script lang="ts">
  import { page } from '$app/state';
  import { companion } from '#lib/companion.svelte.ts';
  import { sessionTitle } from '#lib/format.ts';
  import Conversation from '#lib/chat/Conversation.svelte';

  const id = $derived(page.params.id ?? '');
  const session = $derived(companion.session(id));
  const title = $derived.by(() => {
    if (session) return sessionTitle(session);
    return 'Session';
  });
</script>

<svelte:head><title>{title} · Pi Companion</title></svelte:head>
{#key id}
  <Conversation {id} />
{/key}

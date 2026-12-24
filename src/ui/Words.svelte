<script lang="ts">
  import { onMount } from 'svelte'
  import { app, setWords } from './store.svelte.ts'

  let { close }: { close: () => void } = $props()
  let dialog: HTMLDialogElement
  let text = $state(app.words.join('\n'))
  let remember = $state(app.remember)
  onMount(() => dialog.showModal())

  function done() {
    const words = [...new Set(text.split('\n').map((w) => w.trim()).filter((w) => w.length > 1))]
    if (words.join('\n') !== app.words.join('\n') || remember !== app.remember) setWords(words, remember)
    dialog.close()
  }
</script>

<dialog bind:this={dialog} class="day" onclose={close} aria-labelledby="words-title">
  <h2 id="words-title">Always cover these words</h2>
  <p>Names, projects, clients, addresses: anything only you know is private. One per line.</p>
  <textarea class="field" rows="6" bind:value={text} aria-label="Words to cover, one per line" placeholder={'Asha Rao\nProject Heron'} spellcheck="false"></textarea>
  <label><input type="checkbox" bind:checked={remember} /> Remember on this device</label>
  <div><button class="btn quiet" onclick={() => dialog.close()}>Cancel</button><button class="btn main" onclick={done}>Save words</button></div>
</dialog>

<style>
  textarea { margin: 18px 0 12px; resize: vertical; }
  label { display: flex; align-items: center; gap: 10px; min-height: 44px; }
  input { width: 20px; height: 20px; accent-color: var(--violet); }
  div { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
</style>

<script lang="ts">
  import { fade, fly } from 'svelte/transition'
  import { quintOut } from 'svelte/easing'
  import Hero from './Hero.svelte'
  import Desk from './Desk.svelte'
  import Bench from './Bench.svelte'
  import Words from './Words.svelte'
  import { addFiles, app } from './store.svelte.ts'

  let input: HTMLInputElement
  let dragging = $state(false)
  let wordsOpen = $state(false)
  let offline = $state(false)
  let depth = 0

  const open = () => input.click()
  const place = $derived(app.items.length ? 'bench' : app.desk ? 'desk' : 'home')
  const dark = $derived(place === 'bench' && app.uv)

  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then(() => (offline = true), () => {})
  }

  const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files')
  function drop(e: DragEvent) {
    if (!hasFiles(e)) return
    e.preventDefault()
    depth = 0
    dragging = false
    void addFiles(e.dataTransfer!.files)
  }
  function paste(e: ClipboardEvent) {
    if ((e.target as HTMLElement).closest('input, textarea, dialog')) return
    const files = e.clipboardData?.files
    if (files?.length) return void addFiles(files)
    const text = e.clipboardData?.getData('text/plain')
    if (text && place !== 'bench') app.desk = { text, name: '' }
  }
  function home() {
    if (app.items.some((i) => i.report) && !confirm('Close these files? Copies you haven’t saved will be gone.')) return
    location.reload() // also wipes everything from memory
  }
  // A closed tab takes unsaved clean copies with it.
  function leaving(e: BeforeUnloadEvent) {
    if (app.items.some((i) => i.status === 'cleaning')) e.preventDefault()
  }
</script>

<svelte:window
  ondragenter={(e) => { if (hasFiles(e)) { depth++; dragging = true } }}
  ondragleave={(e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; dragging = false } }}
  ondragover={(e) => hasFiles(e) && e.preventDefault()}
  ondrop={drop} onpaste={paste} onbeforeunload={leaving}
/>

<div class="app {dark ? 'uv' : 'day'}">
  <header>
    <button class="mark" onclick={home} disabled={place === 'home'} aria-label="Unsaid, start over"><i></i>Unsaid</button>
    <div class="right">
      {#if offline}<span class="offline" in:fade>Works with the internet off</span>{/if}
      <button class="btn quiet" onclick={() => (wordsOpen = true)}>Your words{app.words.length ? ` (${app.words.length})` : ''}</button>
    </div>
  </header>

  {#key place}
    <main in:fly={{ y: 28, duration: 650, easing: quintOut }}>
      {#if place === 'home'}
        <Hero {open} {dragging} />
      {:else if place === 'desk'}
        <Desk />
      {:else}
        <Bench {open} />
      {/if}
    </main>
  {/key}

  {#if dragging && place !== 'home'}
    <div class="catch" transition:fade={{ duration: 200 }}>Let go to add</div>
  {/if}
</div>

<input class="sr" type="file" multiple tabindex="-1" aria-hidden="true" bind:this={input} onchange={() => { void addFiles(input.files ?? []); input.value = '' }} />
{#if wordsOpen}<Words close={() => (wordsOpen = false)} />{/if}

<style>
  .app { min-height: 100dvh; display: grid; grid-template-rows: auto 1fr; }
  header { position: relative; z-index: 5; display: flex; align-items: center; justify-content: space-between; padding: 14px clamp(16px, 3vw, 40px); }
  .mark { display: flex; align-items: center; gap: 10px; min-height: 44px; border: 0; background: none; padding: 0; font-weight: 700; font-size: 19px; letter-spacing: -0.02em; opacity: 1; }
  .mark i { width: 26px; height: 9px; border-radius: 2px; background: linear-gradient(90deg, var(--ink) 45%, var(--violet) 45%); transition: background-size 0.3s; }
  .right { display: flex; align-items: center; gap: 12px; }
  .offline { font-size: 14px; color: var(--soft); }
  main { display: grid; min-width: 0; }
  .catch { position: fixed; inset: 12px; z-index: 20; display: grid; place-items: center; border-radius: 24px; background: color-mix(in srgb, var(--violet), transparent 12%); color: #fff; font-size: clamp(28px, 5vw, 56px); font-weight: 700; letter-spacing: -0.03em; pointer-events: none; }
  @media (max-width: 560px) { .offline { display: none; } }
</style>

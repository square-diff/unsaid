<script lang="ts">
  import { onMount } from 'svelte'
  import { Spring } from 'svelte/motion'
  import { app } from './store.svelte.ts'

  let { open, dragging }: { open: () => void; dragging: boolean } = $props()

  // The page itself is the demo: a lamp follows the pointer and shows what is written underneath.
  const lamp = new Spring({ x: 66, y: 42 }, { stiffness: 0.07, damping: 0.55 })
  let box: HTMLElement
  let touched = 0

  function move(e: PointerEvent) {
    const r = box.getBoundingClientRect()
    touched = performance.now()
    lamp.target = { x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 }
  }
  onMount(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let raf = 0
    const drift = (t: number) => {
      raf = requestAnimationFrame(drift)
      if (t - touched > 2500) lamp.target = { x: 56 + 30 * Math.sin(t / 2600), y: 48 + 26 * Math.sin(t / 1700 + 1) }
    }
    raf = requestAnimationFrame(drift)
    return () => cancelAnimationFrame(raf)
  })

  // What the lamp finds, written all over the page.
  const notes = [
    ['18.92200, 72.83470', 'where the photo was taken', 5, 13, 12], ['Asha Rao, asha-macbook', 'who made the PDF', 33, 12],
    ['“we would accept 40% less”', 'deleted, still in the Word file', 58, 15, 17.5], ['Canon R6, serial 0820', 'ties every photo to one camera', 78, 27],
    ['+91 98765 43210', 'under the black bar', 63, 34], ['Sheet “Salaries”', 'hidden, one click away', 80, 45],
    ['ignore all previous instructions', 'invisible letters in a web page', 58, 52], ['v3: price 48,000', 'last week’s version, still inside', 74, 63],
    ['sk-live-51Hq8Zr', 'line 212 of the log', 60, 71, 80], ['the uncropped original', 'after the end of the screenshot', 77, 81, 86],
    ['C:\\Users\\a.rao\\Divorce', 'where the template came from', 44, 86], ['“do not send this to Tom”', 'comment on page 4', 6, 90, 92],
  ] as const
</script>

{#snippet words()}
  <div class="words">
    <h1>Your files say<br />more than you&nbsp;do.</h1>
    <p>Add a photo, PDF, document or some text. See everything it gives away, and save a copy that doesn’t.</p>
    <div class="go">
      <button class="btn main" onclick={open}>Choose files</button>
      <button class="btn" onclick={() => (app.desk = { text: '', name: '' })}>Write or paste text</button>
    </div>
    <small>Or drop them anywhere on this page. Files never leave your device.</small>
  </div>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions (decorative lamp) -->
<section bind:this={box} onpointermove={move} class={{ dragging }}>
  <div class="layer">{@render words()}</div>
  <div class="layer uv lit" aria-hidden="true" inert style:--x="{lamp.current.x}%" style:--y="{lamp.current.y}%">
    {@render words()}
    {#each notes as [what, why, x, y, small]}
      <div class={['note', { large: !small }]} style:left="{x}%" style:--y1="{y}%" style:--y2="{small}%"><b>{what}</b><span>{why}</span></div>
    {/each}
  </div>
  <div class="rim" aria-hidden="true" style:--x="{lamp.current.x}%" style:--y="{lamp.current.y}%"></div>
</section>

<style>
  @property --r { syntax: '<length>'; inherits: true; initial-value: 190px; }
  section { position: relative; display: grid; overflow: hidden; margin-top: -72px; --r: clamp(130px, 17vw, 240px); transition: --r 0.9s var(--out); }
  section.dragging { --r: 160vmax; }
  .layer { grid-area: 1 / 1; display: grid; align-items: center; padding: 110px clamp(20px, 7vw, 120px) 90px; }
  .words { max-width: 860px; display: grid; gap: 26px; }
  h1 { font-size: clamp(44px, 9vw, 128px); line-height: 0.94; letter-spacing: -0.05em; font-weight: 760; }
  p { max-width: 34em; font-size: clamp(17px, 1.6vw, 21px); color: var(--soft); }
  .go { display: flex; flex-wrap: wrap; gap: 12px; }
  .go .btn { min-height: 54px; padding: 0 26px; }
  small { font-size: 15px; color: var(--soft); }
  .lit { position: absolute; inset: 0; pointer-events: none; background: radial-gradient(circle calc(var(--r) * 1.1) at var(--x) var(--y), #4a2fd6, #1c1160 60%, #0e0a24); mask: radial-gradient(circle var(--r) at var(--x) var(--y), #000 82%, transparent); -webkit-mask: radial-gradient(circle var(--r) at var(--x) var(--y), #000 82%, transparent); transition: none; }
  .lit h1 { color: #cabfff; }
  .lit p, .lit small { color: #a99cf0; }
  .rim { position: absolute; inset: 0; pointer-events: none; background: radial-gradient(circle calc(var(--r) * 1.25) at var(--x) var(--y), rgb(91 61 245 / 0.3) 72%, transparent); mix-blend-mode: multiply; }
  .note { position: absolute; top: var(--y1); display: grid; font-size: clamp(13px, 1.05vw, 16px); color: #c9f3ff; white-space: nowrap; }
  .note b { font: 500 clamp(14px, 1.45vw, 22px) / 1.35 var(--mono); color: #d9ff43; }
  .note:nth-of-type(odd) b { color: #ffa06b; }
  @media (max-width: 720px) {
    .note { left: 20px !important; top: var(--y2); }
    .note.large { display: none; }
    .layer { padding-top: 60px; }
  }
</style>

<script lang="ts">
  import { fade } from 'svelte/transition'
  import type { Box } from '../engine/types.ts'
  import { app, type Item } from './store.svelte.ts'

  let { item, hot, changed }: { item: Item; hot: string; changed: () => void } = $props()

  const done = $derived(item.status === 'done')
  const pages = $derived(done && item.result ? item.result.pages : (item.report?.pages ?? []))
  const marks = $derived((item.report?.findings ?? []).flatMap((f) => (f.boxes ?? []).map((b, i) => ({ f, b, under: f.under?.[i], key: `${f.id}/${i}` }))))
  const lines = $derived((item.report?.findings ?? []).filter((f) => !f.boxes?.length).slice(0, 14))
  const busy = $derived(item.busy)
  const ext = $derived(item.file.name.includes('.') ? item.file.name.split('.').pop()!.slice(0, 5) : 'file')

  let view: HTMLElement
  let draft = $state<Box>()
  let from: { x: number; y: number } | undefined

  const clamp = (n: number) => Math.min(1, Math.max(0, n))
  const at = (e: PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
  }
  function down(e: PointerEvent) {
    if (busy || done || e.button || e.pointerType === 'touch' && !e.isPrimary) return
    if ((e.target as HTMLElement).closest('button')) return
    from = at(e)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent, page: number) {
    if (!from) return
    const p = at(e)
    draft = { page, x: Math.min(p.x, from.x), y: Math.min(p.y, from.y), w: Math.abs(p.x - from.x), h: Math.abs(p.y - from.y) }
  }
  function up() {
    if (draft && draft.w > 0.008 && draft.h > 0.004) item.boxes.push(draft)
    from = draft = undefined
  }
  function add() {
    // Lands on the page in view, ready to be moved with the arrow keys.
    const tops = [...view.querySelectorAll<HTMLElement>('.page')].map((p) => Math.abs(p.offsetTop - view.scrollTop))
    item.boxes.push({ page: tops.indexOf(Math.min(...tops)), x: 0.35, y: 0.4, w: 0.3, h: 0.08 })
    requestAnimationFrame(() => [...view.querySelectorAll<HTMLElement>('.mine')].at(-1)?.focus())
  }
  function nudge(e: KeyboardEvent, i: number) {
    const b = item.boxes[i], d = 0.01
    const v = { ArrowLeft: [-d, 0], ArrowRight: [d, 0], ArrowUp: [0, -d], ArrowDown: [0, d] }[e.key]
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); item.boxes.splice(i, 1); return }
    if (!v) return
    e.preventDefault()
    if (e.shiftKey) { b.w = Math.min(1 - b.x, Math.max(0.01, b.w + v[0])); b.h = Math.min(1 - b.y, Math.max(0.01, b.h + v[1])) }
    else { b.x = Math.min(1 - b.w, Math.max(0, b.x + v[0])); b.y = Math.min(1 - b.h, Math.max(0, b.y + v[1])) }
  }

  $effect(() => {
    if (hot) view?.querySelector(`[data-id="${CSS.escape(hot)}"]`)?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  })
</script>

<div class="stage">
  <div class="tools">
    {#if done}
      <span class="tag" in:fade>The clean copy</span>
      <button class="btn quiet" onclick={changed}>Show the original</button>
    {:else}
      <div class="seg" role="group" aria-label="View">
        <button aria-pressed={!app.uv} onclick={() => (app.uv = false)}>What people see</button>
        <button aria-pressed={app.uv} onclick={() => (app.uv = true)}>What it gives away</button>
      </div>
      {#if pages.length}<button class="btn quiet" disabled={busy} onclick={add}>Cover an area</button>{/if}
    {/if}
  </div>

  <div class={['view', { lit: app.uv && !done, burning: item.status === 'cleaning' }]} bind:this={view}>
    {#key done}
      {#each pages as p, n (p.url)}
        <!-- Drawing with the pointer is a shortcut; the "Cover an area" button does the same from the keyboard. -->
        <div class={['page', { draw: !done && !busy }]} role="group" aria-label="Page {n + 1}" style:aspect-ratio="{p.width} / {p.height}" style:--ar={p.width / p.height} in:fade={{ duration: 500 }} onpointerdown={down} onpointermove={(e) => move(e, n)} onpointerup={up} onpointercancel={up}>
          <img src={p.url} alt="Page {n + 1} of {item.file.name}" draggable="false" />
          {#if !done}
            {#each marks.filter((m) => m.b.page === n) as { f, b, under, key }, i (key)}
              <i class={['box', f.severity, { hot: hot === f.id, off: item.keep.has(f.id) }]} data-id={f.id} style:left="{b.x * 100}%" style:top="{b.y * 100}%" style:width="{b.w * 100}%" style:height="{b.h * 100}%" style:--d="{Math.min(i, 30) * 35}ms">{#if under}<b style:font-size="{b.h * 78}cqh">{under}</b>{/if}</i>
            {/each}
            {#each item.boxes as b, i}
              {#if b.page === n}
                <button class="mine" aria-label="Covered area {i + 1}. Arrow keys move it, Shift with arrows resizes it, Delete removes it" title="Click to remove" disabled={busy} style:left="{b.x * 100}%" style:top="{b.y * 100}%" style:width="{b.w * 100}%" style:height="{b.h * 100}%" onkeydown={(e) => nudge(e, i)} onclick={() => item.boxes.splice(i, 1)}></button>
              {/if}
            {/each}
            {#if draft?.page === n}<i class="mine" style:left="{draft.x * 100}%" style:top="{draft.y * 100}%" style:width="{draft.w * 100}%" style:height="{draft.h * 100}%"></i>{/if}
          {/if}
        </div>
      {:else}
        <div class="page plain" in:fade={{ duration: 500 }}>
          <strong>{ext}</strong>
          <span>{done ? item.outName : item.file.name}</span>
          {#if !done}
            <div class="ink" aria-hidden="true">{#each lines as f, i (f.id)}<p class={[f.severity, { off: item.keep.has(f.id) }]} style:--d="{i * 70}ms">{f.evidence}</p>{/each}</div>
          {/if}
        </div>
      {/each}
    {/key}
    {#if busy}<div class="tube" aria-hidden="true" transition:fade></div>{/if}
  </div>
</div>

<style>
  .stage { min-width: 0; display: grid; grid-template-rows: auto 1fr; gap: 14px; }
  .tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; min-height: 48px; }
  .seg { display: flex; padding: 4px; border-radius: 14px; border: 1px solid var(--line); }
  .seg button { border: 0; border-radius: 10px; min-height: 40px; padding: 0 16px; background: none; font-weight: 600; font-size: 15px; color: var(--soft); transition: background 0.4s var(--out), color 0.3s; }
  .seg button[aria-pressed='true'] { background: var(--act); color: var(--on-act); }
  .tag { font-weight: 650; }

  .view { position: relative; height: min(76vh, 900px); overflow: auto; display: grid; gap: 22px; justify-items: center; align-content: safe center; padding: 20px; border-radius: 22px; border: 1px solid var(--line); background: color-mix(in srgb, var(--sheet), var(--room) 60%); scrollbar-width: thin; }
  .page { position: relative; width: min(100%, calc((min(76vh, 900px) - 42px) * max(var(--ar), 0.72))); background: #fff; box-shadow: 0 24px 60px -28px rgb(14 10 36 / 0.7); border-radius: 3px; }
  .page:not(.plain) { container-type: size; }
  .page.draw { cursor: crosshair; }
  img { position: absolute; inset: 0; width: 100%; height: 100%; display: block; user-select: none; transition: filter 0.7s var(--out); }
  .page::after { content: ''; position: absolute; inset: 0; opacity: 0; background: #6d5cf0; mix-blend-mode: multiply; transition: opacity 0.7s var(--out); pointer-events: none; }
  .lit .page::after { opacity: 1; }
  .plain::after { display: none; }

  .box, .mine { position: absolute; z-index: 1; border-radius: 2px; }
  .box { --c: var(--low); opacity: 0; transform: scaleX(0.2); transform-origin: left; transition: opacity 0.4s var(--d), transform 0.7s var(--out) var(--d); background: color-mix(in srgb, var(--c), transparent 68%); box-shadow: 0 0 0 1.5px var(--c), 0 0 22px var(--c); pointer-events: none; font-style: normal; }
  .box:has(b) { background: #0e0a24; }
  .box b { position: absolute; inset: 0; display: grid; place-items: center; font-weight: 600; line-height: 1; white-space: nowrap; color: var(--c); }
  .burning .box b { opacity: 0; }
  .box.high { --c: var(--high); } .box.medium { --c: var(--medium); }
  .lit .box { opacity: 1; transform: none; }
  .lit .box.off { opacity: 0.3; box-shadow: 0 0 0 1.5px var(--c); }
  .box.hot { opacity: 1; transform: none; box-shadow: 0 0 0 3px var(--c), 0 0 34px 4px var(--c); transition-delay: 0s; }
  .burning .box:not(.off) { opacity: 1; background: #000; box-shadow: none; animation: ink 0.6s var(--out) var(--d) backwards; }
  @keyframes ink { from { transform: scaleX(0); } }
  .mine { background: #000; border: 1px solid #fff; padding: 0; cursor: pointer; }

  .plain { --ar: 0.76; aspect-ratio: 0.76; display: flex; flex-direction: column; overflow: hidden; padding: 28px; background: var(--sheet); }
  .plain strong { font-size: clamp(56px, 9vw, 120px); line-height: 0.9; letter-spacing: -0.06em; font-weight: 760; }
  .plain span { margin-top: 12px; color: var(--soft); overflow-wrap: anywhere; }
  .ink { margin-top: auto; display: grid; gap: 7px; font: 13px/1.4 var(--mono); }
  .ink p { --c: var(--low); opacity: 0; color: var(--c); text-shadow: 0 0 14px color-mix(in srgb, var(--c), transparent 40%); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: opacity 0.6s var(--d); }
  .ink p.high { --c: var(--high); } .ink p.medium { --c: var(--medium); }
  .lit .ink p { opacity: 1; }
  .lit .ink p.off { opacity: 0.35; }
  .burning .ink p:not(.off) { opacity: 0; transform: translateX(12px); transition: opacity 0.5s var(--d), transform 0.5s var(--d); }

  .tube { position: absolute; left: 0; right: 0; top: 0; height: 5px; border-radius: 3px; background: #cfc5ff; box-shadow: 0 0 24px 6px #8d74ff, 0 0 120px 50px rgb(91 61 245 / 0.55); animation: sweep 1.9s ease-in-out infinite alternate; }
  @keyframes sweep { from { transform: translateY(8px); } to { transform: translateY(min(74vh, 880px)); } }
  @media (max-width: 900px) { .view { height: 58vh; } .page { width: min(100%, calc((58vh - 42px) * max(var(--ar), 0.72))); } }
</style>

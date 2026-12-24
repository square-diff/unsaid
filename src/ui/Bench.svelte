<script lang="ts">
  import { flip } from 'svelte/animate'
  import { fade, fly, slide } from 'svelte/transition'
  import { quintOut } from 'svelte/easing'
  import type { Finding } from '../engine/types.ts'
  import Stage from './Stage.svelte'
  import Seal from './Seal.svelte'
  import { app, cleanItem, current, removeItem, save, saveAll } from './store.svelte.ts'

  let { open }: { open: () => void } = $props()

  const item = $derived(current()!)
  const all = $derived(item?.report?.findings ?? [])
  const groups = $derived([
    { name: 'Hidden in the file', hint: 'Always removed', list: all.filter((f) => f.fix === 'always') },
    { name: 'In plain sight', hint: 'Switch off what may stay', list: all.filter((f) => f.fix === 'choice') },
    { name: 'Only you can fix', hint: 'These stay in the clean copy', list: all.filter((f) => f.fix === 'manual') },
  ].filter((g) => g.list.length))
  const total = $derived(all.length + item.boxes.length)
  const ready = $derived(app.items.filter((i) => i.status === 'ready'))
  const finished = $derived(app.items.filter((i) => i.status === 'done' && !i.result!.left.length))
  const left = $derived(item.result?.left ?? [])
  const on = (f: Finding) => f.fix === 'manual' || !item.keep.has(f.id)
  const paged = $derived(item.progress[1] > 1)

  let hot = $state('')
  let sealing = $state(false)

  /** Any change of mind makes the finished copy out of date. */
  function changed() {
    if (item.status === 'done') { item.result?.pages.forEach((p) => URL.revokeObjectURL(p.url)); item.result = undefined; item.status = 'ready'; app.uv = true }
  }
  function toggle(f: Finding) {
    item.keep.has(f.id) ? item.keep.delete(f.id) : item.keep.add(f.id)
    changed()
  }
  async function cleanAll() {
    for (const i of ready) await cleanItem(i)
  }
  const order = { high: 0, medium: 1, low: 2 }
  const sorted = (l: Finding[]) => [...l].sort((a, b) => order[a.severity] - order[b.severity])
  const levels = { high: 'Serious', medium: 'Personal', low: 'Minor' }
</script>

<div class="bench">
  <nav aria-label="Files">
    <ul>
      {#each app.items as i (i.id)}
        <li animate:flip={{ duration: 400 }} in:fly={{ y: 16, duration: 450, easing: quintOut }} class={{ on: i.id === app.current }}>
          <button class="pick" aria-current={i.id === app.current} onclick={() => { app.current = i.id; app.uv = i.status !== 'done' }}>
            <span class="name">{i.file.name}</span>
            <span class="state {i.status}">{i.status === 'waiting' ? 'Waiting' : i.status === 'scanning' ? 'Reading' : i.status === 'cleaning' ? 'Cleaning' : i.status === 'error' ? 'Problem' : i.status === 'done' ? (i.result!.left.length ? 'Not clean yet' : 'Clean') : `${i.report!.findings.length} found`}</span>
          </button>
          <button class="x" aria-label="Remove {i.file.name}" disabled={i.status === 'scanning' || i.status === 'cleaning'} onclick={() => removeItem(i)}>×</button>
        </li>
      {/each}
    </ul>
    <div class="batch">
      <button class="btn" onclick={open}>Add files</button>
      {#if ready.length > 1}<button class="btn" onclick={cleanAll}>Clean all {ready.length}</button>{/if}
      {#if finished.length > 1}<button class="btn main" onclick={saveAll}>Save {finished.length} clean files</button>{/if}
    </div>
  </nav>

  {#key item.id}
    <Stage {item} {hot} {changed} />
  {/key}

  <aside>
    {#if item.status === 'error'}
      <div class="top" in:fade><h2>This one didn’t work</h2><p>{item.error}</p></div>
    {:else if item.status === 'waiting' || item.status === 'scanning'}
      <div class="top" in:fade role="status"><h2>Looking underneath…</h2><p>{paged ? `Page ${Math.min(item.progress[0] + 1, item.progress[1])} of ${item.progress[1]}` : 'Checking hidden data and readable text.'}</p></div>
    {:else if item.status === 'done' && item.result}
      <div class="top" in:fly={{ y: 20, duration: 600, easing: quintOut }} role="status">
        {#if left.length}
          <h2>{left.length === 1 ? 'One thing is' : `${left.length} things are`} still in there</h2>
          <p>We read the new copy from scratch and it isn’t clean. Cover these by hand on the original, then try again.</p>
          <ul class="left">{#each left as f (f.id)}<li><b>{f.title}</b> <span class="mono">{f.evidence}</span></li>{/each}</ul>
          <button class="btn main" onclick={changed}>Back to the original</button>
        {:else}
          <h2>{item.left.length ? 'Clean, except what only you can fix' : 'Clean'}</h2>
          <p>We read the new copy from scratch and found {item.keep.size ? 'only what you chose to keep' : item.left.length ? 'only the items below' : 'nothing private'}.</p>
          <label for="out">File name</label>
          <input id="out" class="field" bind:value={item.outName} />
          <div class="acts">
            <button class="btn main" onclick={() => save(item.result!.bytes, item.outName, item.result!.mime)}>Save clean copy</button>
            <button class="btn" onclick={() => (sealing = true)}>Seal with a passphrase</button>
          </div>
          <button class="btn quiet" onclick={changed}>Change something</button>
        {/if}
      </div>
    {:else}
      <div class="top" in:fly={{ y: 20, duration: 600, easing: quintOut }}>
        <h2>{total === 0 ? 'Nothing to hide here' : total === 1 ? 'This file gives away one thing' : `This file gives away ${total} things`}</h2>
        {#if total === 0}<p>We found no hidden data and nothing that looks private.</p>{/if}
        {#if item.report?.format === 'pdf'}
          <label class="opt"><input type="checkbox" bind:checked={item.searchable} /> Keep the text searchable</label>
        {/if}
        <button class="btn main wide" disabled={item.busy || !total} onclick={() => cleanItem(item)}>{item.status === 'cleaning' ? (paged ? `Cleaning page ${Math.min(item.progress[0] + 1, item.progress[1])} of ${item.progress[1]}` : 'Cleaning…') : 'Make a clean copy'}</button>
      </div>
    {/if}

    {#if item.status !== 'scanning' && item.status !== 'waiting' && item.status !== 'error'}
      {#each groups as g (g.name)}
        {#if item.status !== 'done' || g.name === 'Only you can fix'}
          <section out:slide={{ duration: 500, easing: quintOut }}>
            <div class="gh"><h3>{g.name}</h3><span>{g.hint}</span></div>
            <ul>
              {#each sorted(g.list) as f, n (f.id)}
                <li class={['f', f.severity, { off: !on(f) }]} in:fly|global={{ y: 18, duration: 500, delay: Math.min(n, 12) * 45, easing: quintOut }} onpointerenter={() => (hot = f.id)} onpointerleave={() => (hot = '')}>
                  <div class="t"><b>{f.title}</b><span class="sev">{levels[f.severity]}{f.where ? `, ${f.where}` : ''}</span></div>
                  <p class="mono">{f.evidence}</p>
                  {#if f.fix === 'choice'}
                    <button class="switch" role="switch" aria-checked={on(f)} aria-label="Cover {f.evidence}" disabled={item.busy} onfocus={() => (hot = f.id)} onblur={() => (hot = '')} onclick={() => toggle(f)}><i></i></button>
                  {/if}
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      {/each}
      {#if item.report?.notes.length}
        <ul class="notes">{#each item.report.notes as n (n)}<li>{n}</li>{/each}</ul>
      {/if}
    {/if}
  </aside>
</div>

{#if sealing && item.result}<Seal bytes={item.result.bytes} name={item.outName} close={() => (sealing = false)} />{/if}

<style>
  .bench { display: grid; grid-template-columns: minmax(0, 1fr) minmax(320px, 420px); grid-template-rows: auto 1fr; gap: 16px 28px; padding: 4px clamp(16px, 3vw, 40px) 32px; min-width: 0; }
  nav { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; min-width: 0; }
  nav ul { display: flex; gap: 8px; overflow-x: auto; min-width: 0; padding: 3px; }
  nav li { display: flex; flex: none; max-width: 260px; border: 1px solid var(--line); border-radius: 12px; background: transparent; transition: background 0.3s; }
  nav li.on { background: var(--sheet); border-color: var(--soft); }
  .pick { display: grid; min-width: 0; padding: 7px 4px 7px 14px; border: 0; background: none; text-align: left; line-height: 1.3; }
  .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: 15px; }
  .state { font-size: 13px; color: var(--soft); }
  .state.scanning, .state.cleaning { animation: pulse 1s infinite alternate ease-in-out; }
  @keyframes pulse { to { opacity: 0.4; } }
  .x { border: 0; background: none; min-width: 40px; font-size: 20px; color: var(--soft); }
  .batch { display: flex; gap: 8px; flex-wrap: wrap; }

  aside { min-width: 0; display: grid; align-content: start; gap: 26px; }
  .top { display: grid; gap: 14px; justify-items: start; }
  h2 { font-size: clamp(26px, 2.6vw, 36px); line-height: 1.08; letter-spacing: -0.035em; font-weight: 720; text-wrap: balance; }
  .top p { color: var(--soft); }
  .top label:not(.opt) { font-weight: 600; margin-bottom: -8px; }
  .opt { display: flex; align-items: center; gap: 10px; min-height: 32px; }
  .opt input { width: 20px; height: 20px; accent-color: var(--violet); }
  .wide { width: 100%; min-height: 54px; }
  .acts { display: flex; flex-wrap: wrap; gap: 10px; }
  .left { display: grid; gap: 8px; }

  .gh { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding-bottom: 8px; }
  h3 { font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
  .gh span { font-size: 14px; color: var(--soft); }
  .f { position: relative; padding: 12px 0; border-top: 1px solid var(--line); transition: opacity 0.3s; }
  .f.high { --c: var(--high); } .f.medium { --c: var(--medium); } .f.low { --c: var(--low); }
  .f:has(.switch) { padding-right: 64px; }
  .t { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; }
  .sev { font-size: 14px; color: var(--soft); }
  .f p { margin-top: 3px; color: var(--c); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; line-clamp: 4; overflow: hidden; }
  .f.off { opacity: 0.6; }
  .f.off p { color: var(--soft); }
  .switch { position: absolute; right: 0; top: 10px; width: 52px; height: 44px; border: 0; background: none; padding: 0; }
  .switch::before { content: ''; position: absolute; inset: 7px 0; border-radius: 15px; border: 1.5px solid var(--soft); transition: background 0.25s; }
  .switch[aria-checked='true']::before { background: var(--act); border-color: transparent; }
  .switch i { position: absolute; top: 12px; left: 5px; width: 20px; height: 20px; border-radius: 50%; background: var(--soft); transition: transform 0.4s var(--out), background 0.25s; }
  .switch[aria-checked='true'] i { transform: translateX(22px); background: var(--on-act); }
  .notes { display: grid; gap: 6px; font-size: 14px; color: var(--soft); }

  @media (max-width: 900px) { .bench { grid-template-columns: minmax(0, 1fr); } }
</style>

<script lang="ts">
  import { untrack } from 'svelte'
  import { SvelteSet } from 'svelte/reactivity'
  import { fly, scale } from 'svelte/transition'
  import { detect } from '../engine/detect.ts'
  import { mask, matchId, unmask } from '../engine/text.ts'
  import { app, save } from './store.svelte.ts'

  let text = $state(untrack(() => app.desk!.text))
  let reply = $state('')
  let copied = $state('')
  const keep = new SvelteSet<string>()

  const matches = $derived(detect(text, app.words))
  const safe = $derived(mask(text, keep, app.words))
  const nameOf = $derived(new Map([...safe.originals].map(([k, v]) => [v, k])))
  const restored = $derived(unmask(reply, safe.originals))
  const covered = $derived(matches.filter((m) => !keep.has(matchId(m))).length)

  // shortcut: a chip per match for the first 2,000, plain text after that. Virtualise if people paste bigger logs.
  const pieces = $derived.by(() => {
    if (matches.length > 2000) return [{ s: safe.text, id: '', kind: '', kept: false }]
    const out: { s: string; id: string; kind: string; kept: boolean }[] = []
    let at = 0
    for (const m of matches) {
      out.push({ s: text.slice(at, m.start), id: '', kind: '', kept: false })
      const id = matchId(m), kept = keep.has(id)
      out.push({ s: m.kind === 'invisible-text' ? m.value : kept ? m.value : (nameOf.get(m.value) ?? '[HIDDEN]'), id, kind: m.kind === 'invisible-text' ? 'gone' : m.title, kept })
      at = m.end
    }
    out.push({ s: text.slice(at), id: '', kind: '', kept: false })
    return out
  })

  async function copy(what: string, s: string) {
    await navigator.clipboard.writeText(s)
    copied = what
    setTimeout(() => (copied = ''), 1800)
  }
  const flip = (id: string) => (keep.has(id) ? keep.delete(id) : keep.add(id))
  const outName = $derived((app.desk?.name || 'text.txt').replace(/(\.[^.]*)?$/, '-clean$1'))
</script>

<section>
  <div class="pair">
    <div class="pane">
      <label for="in">Your text</label>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea id="in" bind:value={text} autofocus spellcheck="false" placeholder="Paste a message, a log, some code or a prompt for an AI"></textarea>
    </div>
    <div class="pane out uv">
      <div class="head">
        <h2>Safe to share</h2>
        <span role="status">{matches.length ? `${covered} of ${matches.length} covered` : text ? 'Nothing private found' : ''}</span>
      </div>
      <div class="safe" role="region" aria-label="Safe version">
        {#each pieces as p, i (i)}{#if p.id}{#key p.s + p.kept}{#if p.kind === 'gone'}<span class="chip gone" in:scale={{ start: 0.7, duration: 300 }} title="Hidden characters, removed">{p.s}</span>{:else}<button class={['chip', { kept: p.kept }]} in:scale={{ start: 0.7, duration: 300 }} aria-pressed={!p.kept} title="{p.kind}. Click to {p.kept ? 'cover' : 'keep'}" onclick={() => flip(p.id)}>{p.s}</button>{/if}{/key}{:else}{p.s}{/if}{/each}
      </div>
      <div class="acts">
        <button class="btn main" disabled={!text} onclick={() => copy('safe', safe.text)}>{copied === 'safe' ? 'Copied' : 'Copy safe text'}</button>
        <button class="btn" disabled={!text} onclick={() => save(safe.text, outName, 'text/plain')}>Save as file</button>
      </div>
    </div>
  </div>
  {#if safe.originals.size}
    <div class="back" in:fly={{ y: 20, duration: 500 }}>
      <div class="pane">
        <label for="reply">Got an answer? Paste it here to put the real values back</label>
        <textarea id="reply" bind:value={reply} rows="4" spellcheck="false" placeholder={`Dear ${[...safe.originals.keys()][0]}, …`}></textarea>
      </div>
      {#if reply}
        <div class="pane" in:fly={{ x: 24, duration: 450 }}>
          <div class="head"><h2>With the real values</h2><button class="btn" onclick={() => copy('back', restored)}>{copied === 'back' ? 'Copied' : 'Copy'}</button></div>
          <div class="safe">{restored}</div>
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  section { display: grid; gap: 20px; padding: 8px clamp(16px, 3vw, 40px) 40px; grid-template-rows: 1fr auto; min-width: 0; }
  .pair, .back { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: 20px; min-width: 0; }
  .pane { display: grid; grid-template-rows: auto 1fr auto; gap: 12px; min-width: 0; padding: 20px; border-radius: 20px; background: var(--sheet); border: 1px solid var(--line); }
  .out { box-shadow: 0 30px 80px -30px rgb(91 61 245 / 0.55); }
  label, h2 { font-size: 17px; font-weight: 650; letter-spacing: -0.01em; }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .head span { color: var(--soft); font-size: 15px; font-variant-numeric: tabular-nums; }
  textarea { width: 100%; resize: vertical; border: 0; background: none; padding: 0; outline-offset: 8px; border-radius: 4px; }
  .pair textarea, .pair .safe { min-height: min(46vh, 460px); }
  textarea, .safe { font: 14px/1.75 var(--mono); font-size: 13.5px; }
  .safe { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 62vh; overflow: auto; padding: 2px; }
  .chip { display: inline; font: inherit; border: 0; border-radius: 5px; padding: 2px 5px; margin: 0 1px; background: var(--medium); color: #14161f; }
  .chip:hover { background: #fff; }
  .chip.kept { background: none; color: inherit; box-shadow: inset 0 0 0 1px var(--soft); }
  .chip.gone { background: none; color: var(--high); text-decoration: line-through; }
  .acts { display: flex; flex-wrap: wrap; gap: 10px; }
</style>

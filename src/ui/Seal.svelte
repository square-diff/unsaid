<script lang="ts">
  import { onMount } from 'svelte'
  import { newPassphrase, seal } from '../engine/seal.ts'
  import { save } from './store.svelte.ts'

  let { bytes, name, close }: { bytes: Uint8Array; name: string; close: () => void } = $props()
  let dialog: HTMLDialogElement
  let pass = $state(newPassphrase())
  let copied = $state(false)
  let step = $state<'idle' | 'busy' | 'done' | 'failed'>('idle')
  onMount(() => dialog.showModal())

  async function go(e: SubmitEvent) {
    e.preventDefault()
    step = 'busy'
    try {
      save(await seal(bytes, name, pass), 'sealed-file.html', 'text/html')
      step = 'done'
    } catch {
      step = 'failed'
    }
  }
</script>

<dialog bind:this={dialog} class="day" onclose={close} aria-labelledby="seal-title">
  <h2 id="seal-title">Seal it with a passphrase</h2>
  <p>You get a web page that holds the file, encrypted. The other person opens the page and types the passphrase. They don’t need Unsaid or an internet connection.</p>
  <form onsubmit={go}>
    <label for="pass">Passphrase</label>
    <div class="row">
      <input id="pass" class="field mono" bind:value={pass} minlength="12" required autocomplete="off" spellcheck="false" oninput={() => { copied = false; step = 'idle' }} />
      <button type="button" class="btn" onclick={() => navigator.clipboard.writeText(pass).then(() => (copied = true))}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
    <p role="status">{step === 'done' ? 'Sealed file saved. Send the passphrase some other way than the file, for example by phone.' : step === 'failed' ? 'The file is too big to seal in this browser. Try a smaller one.' : 'Nobody can recover it if it’s lost, us included.'}</p>
    <div class="end"><button type="button" class="btn quiet" onclick={() => dialog.close()}>Close</button><button class="btn main" disabled={step === 'busy'}>{step === 'busy' ? 'Sealing…' : 'Save sealed file'}</button></div>
  </form>
</dialog>

<style>
  form { display: grid; gap: 8px; margin-top: 20px; }
  label { font-weight: 600; }
  .row { display: flex; gap: 8px; }
  .row input { min-width: 0; }
  .end { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
</style>

import { cleanOffice, scanOffice } from './office.ts'

onmessage = async ({ data: { bytes, words, keep } }) => {
  try {
    postMessage({ result: keep ? await cleanOffice(bytes, keep, words) : await scanOffice(bytes, words) })
  } catch (e) {
    postMessage({ error: e instanceof Error ? e.message : 'This document couldn’t be read.' })
  }
}

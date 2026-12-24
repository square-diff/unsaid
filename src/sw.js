const CACHE = 'unsaid-__VERSION__'
const FILES = ["__FILES__"]

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))))
})
self.addEventListener('activate', (e) => {
  // Other apps can live on the same origin (GitHub Pages), so only touch our own caches.
  e.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith('unsaid-') && n !== CACHE).map((n) => caches.delete(n)))))
})
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return
  e.respondWith(caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true, ignoreVary: true })).then((hit) => hit ?? fetch(e.request)))
})

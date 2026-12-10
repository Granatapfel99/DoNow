/* DoNow Service Worker — liegt NEBEN der index.html im Repo.
   • App-Seite: immer frisch aus dem Netz (Updates kommen sofort an);
     bei Funkloch/langsamem Netz nach 3,5 s die gespeicherte Version → Offline-Start.
   • Supabase-Client: sofort aus dem Speicher, im Hintergrund aktualisiert.
   • Daten (Supabase) werden nie angefasst — die synchronisiert die App selbst.
   • Push: zeigt Erinnerungen auch bei geschlossener App; Tipp öffnet direkt die Aufgabe. */
const SHELL = 'donow-shell-v6';
const ASSETS = 'donow-assets-v6';
const NET_TIMEOUT = 3500;

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(SHELL)
      .then(c => c.add(new Request(self.registration.scope, { cache: 'reload' })))
      .catch(() => {})
  );
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keep = [SHELL, ASSETS];
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => !keep.includes(k)).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (/(^|\.)supabase\.(co|in)$/.test(url.hostname)) return;
  if (req.mode === 'navigate') { e.respondWith(networkFirst(e, req, self.registration.scope)); return; }
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(staleWhileRevalidate(e, req));
    return;
  }
  if (url.origin === self.location.origin) e.respondWith(networkFirst(e, req, req));
});

async function networkFirst(e, req, key) {
  const cache = await caches.open(SHELL);
  // App-Seite immer beim Server nachfragen (no-cache = kurze 304-Prüfung). GitHub Pages
  // hält sie sonst bis zu 10 Min im Browser-Cache → Updates kamen verzögert an.
  const isNav = req.mode === 'navigate';
  const net = (isNav ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req))
    .then(async resp => {
      // Weitergeleitete Antworten darf Safari für Navigationen nicht annehmen → neu verpacken
      if (resp && resp.redirected) resp = new Response(await resp.blob(), { status: resp.status, statusText: resp.statusText, headers: resp.headers });
      if (resp && resp.ok) cache.put(key, resp.clone()).catch(() => {});
      return resp;
    }).catch(() => null);
  e.waitUntil(net);
  const first = await Promise.race([net, new Promise(r => setTimeout(() => r('timeout'), NET_TIMEOUT))]);
  if (first && first !== 'timeout' && first.ok) return first;
  const cached = await cache.match(key, { ignoreSearch: true });
  if (cached) return cached;
  const late = first === 'timeout' ? await net : first;
  if (late) return late;
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="background:#000;color:#fff;font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0">' +
    '<p>Kein Netz — DoNow wurde auf diesem Gerät noch nie geladen.</p></body>',
    { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}

async function staleWhileRevalidate(e, req) {
  const cache = await caches.open(ASSETS);
  const cached = await cache.match(req);
  const net = fetch(req).then(resp => {
    if (resp && (resp.ok || resp.type === 'opaque')) cache.put(req, resp.clone()).catch(() => {});
    return resp;
  }).catch(() => null);
  if (cached) { e.waitUntil(net); return cached; }
  const resp = await net;
  return resp || Response.error();
}

/* ── Push: Erinnerung anzeigen ──
   Payload vom Server (Edge Function „donow-push“): { title, body, tag, taskId, view, url }
   view: 'training' (Pause vorbei) · 'checkin' (Tagesform-Check) → öffnet direkt die passende Ansicht */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  const url = d.url || (self.registration.scope + (d.taskId ? '#task=' + encodeURIComponent(d.taskId) : d.view ? '#view=' + encodeURIComponent(d.view) : ''));
  e.waitUntil(self.registration.showNotification(d.title || 'DoNow', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    timestamp: d.ts || Date.now(),
    data: { url, taskId: d.taskId || null, view: d.view || null }
  }));
});

/* Tipp auf die Benachrichtigung: offene DoNow-App nach vorne holen und die Aufgabe öffnen —
   sonst DoNow mit #task=… starten (die App öffnet die Aufgabe dann selbst). */
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const target = new URL(data.url || self.registration.scope, self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope) && 'focus' in w) {
        await w.focus();
        if (data.taskId) w.postMessage({ type: 'open-task', taskId: data.taskId });
        else if (data.view) w.postMessage({ type: 'open-view', view: data.view });
        return;
      }
    }
    return self.clients.openWindow(target);
  })());
});

/* Abo wurde vom Browser erneuert → mit demselben Server-Schlüssel neu abonnieren.
   Die App speichert das neue Abo beim nächsten Öffnen automatisch in Supabase. */
self.addEventListener('pushsubscriptionchange', e => {
  const old = e.oldSubscription;
  if (!old || !old.options || !old.options.applicationServerKey) return;
  e.waitUntil(self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: old.options.applicationServerKey }).catch(() => {}));
});

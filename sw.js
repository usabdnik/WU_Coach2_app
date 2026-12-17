// Service Worker для WU Coach PWA - Offline-First кэширование

const CACHE_NAME = 'wu-coach-v9-goals-summary';
const CACHE_URLS = [
    './',
    './index.html',
    './manifest.json',
    './icons/icon-16x16.png',
    './icons/icon-32x32.png',
    './icons/icon-57x57.png',
    './icons/icon-60x60.png',
    './icons/icon-72x72.png',
    './icons/icon-76x76.png',
    './icons/icon-96x96.png',
    './icons/icon-114x114.png',
    './icons/icon-120x120.png',
    './icons/icon-128x128.png',
    './icons/icon-144x144.png',
    './icons/icon-152x152.png',
    './icons/icon-180x180.png',
    './icons/icon-192x192.png',
    './icons/icon-384x384.png',
    './icons/icon-512x512.png'
];

const SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';

// Запросы с reload обходят HTTP-кэш предыдущей версии Pages. При ошибке
// addAll установка прерывается, поэтому рабочий кэш остаётся на месте.
self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        const requests = CACHE_URLS.map(path => new Request(new URL(path, self.registration.scope), { cache: 'reload' }));
        await cache.addAll(requests);
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names.filter(name => name.startsWith('wu-coach-v') && name !== CACHE_NAME)
            .map(name => caches.delete(name)));
        await self.clients.claim();
    })());
});

async function loadSDK(request) {
    const cache = await caches.open(CACHE_NAME);
    let response;
    try {
        response = await fetch(request);
    } catch (error) {
        const cached = await cache.match(request);
        if (cached) return cached;
        throw error;
    }
    if (response.ok || response.type === 'opaque') {
        try {
            await cache.put(request, response.clone());
        } catch (error) {
            console.warn('Не удалось сохранить SDK для офлайн-режима', error);
        }
    }
    return response;
}

// Только оболочка этого приложения и его SDK. Остальные запросы, включая
// чтение и запись персональных данных, остаются в ведении браузера.
self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET' || new URL(request.url).hostname.endsWith('.supabase.co')) return;
    if (request.url === SDK_URL) {
        event.respondWith(loadSDK(request));
        return;
    }
    if (!CACHE_URLS.some(path => new URL(path, self.registration.scope).href === request.url)) return;
    event.respondWith(caches.open(CACHE_NAME).then(async cache => (await cache.match(request)) || fetch(request)));
});

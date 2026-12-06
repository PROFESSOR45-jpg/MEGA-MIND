/**
 * Resolves the WhatsApp Web version to announce.
 *
 * Baileys' fetchLatestBaileysVersion() does NOT throw when its lookup fails —
 * it returns a stale built-in version with isLatest:false, and WhatsApp then
 * rejects the connection with code 405. So we only trust it when isLatest is
 * true, otherwise read the current revision from WhatsApp Web directly, and
 * finally fall back to the version bundled in the installed Baileys.
 */
const { fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');

const withTimeout = (p, ms) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

async function getWaVersion() {
    let fallback;
    try {
        const r = await withTimeout(fetchLatestBaileysVersion(), 6000);
        if (r && Array.isArray(r.version)) {
            if (r.isLatest) return { version: r.version, isLatest: true, source: 'baileys' };
            fallback = r.version; // Baileys' bundled default
        }
    } catch (_) { /* try next source */ }

    try {
        const res = await withTimeout(fetch('https://web.whatsapp.com/sw.js', {
            headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' }
        }), 6000);
        if (res.ok) {
            const m = (await res.text()).match(/\\?"client_revision\\?":\s*(\d{6,})/);
            if (m) return { version: [2, 3000, Number(m[1])], isLatest: true, source: 'whatsapp-web' };
        }
    } catch (_) { /* use bundled default */ }

    return { version: fallback, isLatest: false, source: 'bundled' };
}

module.exports = { getWaVersion };

/**
 * MEGA MIND — WhatsApp Bot
 * Entrypoint: connects to WhatsApp via Baileys, resolves a session (local,
 * pasted, or fetched from the separate session server), and wires up all
 * commands and automatic features.
 */

const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason,
    makeCacheableSignalKeyStore,
    generateWAMessageFromContent,
    proto
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const { getWaVersion } = require('./lib/waVersion');
const qrcode = require('qrcode-terminal');
const fs = require('fs-extra');
const path = require('path');
const http = require('http');

const config = require('./config');
const sessionManager = require('./lib/sessionManager');
const db = require('./lib/database');
const MegaHandler = require('./lib/megaHandler');
const PresenceManager = require('./lib/presence');
const AntiBug = require('./lib/antibug');
const AutoBlock = require('./lib/autoBlock');
const StatusReactor = require('./lib/statusReact');
const CommandReactor = require('./lib/commandReactor');
const CommandHandler = require('./lib/commandHandler');
const GroupEvents = require('./lib/groupEvents');
const AntiDelete = require('./lib/antiDelete');
const { parseMessage, getText } = require('./lib/messageParser');
const menuState = require('./lib/menuState');
const { renderCategory, renderMainMenu, CATEGORIES } = require('./lib/menuRender');

const C = { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[0m', c: '\x1b[36m', m: '\x1b[35m' };

const logo = `
${C.c}╔═══════════════════════════════════════╗
║         ${C.g}M E G A   M I N D${C.c}              ║
║      WhatsApp Bot — v${config.VERSION}            ║
╚═══════════════════════════════════════╝${C.r}
`;

// ---- health endpoint -------------------------------------------------------
// Only starts when the host provides PORT (Render "Web Service"). A background
// worker has no PORT, so nothing is opened there. Point a free uptime monitor
// at GET /health to keep a free instance awake and to see connection state.
const healthPort = Number(process.env.PORT || 0);
const connectionState = { connected: false, user: null };

if (healthPort) {
    const health = http.createServer((req, res) => {
        if (req.url !== '/' && req.url !== '/health') {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            bot: config.BOT_NAME,
            version: config.VERSION,
            connected: connectionState.connected,
            user: connectionState.user,
            uptimeSeconds: Math.round(process.uptime())
        }));
    });
    health.on('error', (err) => console.error(`${C.y}⚠️  Health server failed: ${err.message}${C.r}`));
    health.listen(healthPort, () => console.log(`${C.g}❤️  Health check listening on :${healthPort}${C.r}`));
}

// Codes that mean the session is dead and cannot be reused.
// IMPORTANT: 428 (connectionClosed) is NOT included here — it's an ordinary,
// often transient disconnect (network blip, WA server restart, host idling)
// and does NOT mean the session is invalid. Wiping the session on every 428
// was the cause of repeated logout loops: it forced the bot to fall back to
// re-decoding the original static SESSION_ID on every restart, which had
// already drifted out of sync with WhatsApp's side after the first real
// connection — causing another disconnect, another wipe, forever.
const DEAD_SESSION_CODES = [
    440,  // connectionReplaced — another device/session took over
    401,  // loggedOut — session explicitly revoked by WhatsApp
    403,  // forbidden — account/session banned
    DisconnectReason.loggedOut
];

let reconnectAttempts = 0;
let hasSetProfilePic = false;
let hasSentSessionCard = false;
const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_RECONNECT_DELAY_MS = 30000;

async function clearSession() {
    await fs.remove(config.SESSION_DIR).catch(() => {});
    console.log(`${C.y}🗑️  Local session cleared.${C.r}`);
}

// Rebuilds the current live SESSION_ID from whatever's actually on disk
// right now (not the possibly-stale static one in set.js) — this is what
// the phone gets, so it always matches the session actually in use.
function buildCurrentSessionString() {
    const credsPath = path.join(config.SESSION_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return null;
    const creds = fs.readJsonSync(credsPath);
    return 'MEGA~' + Buffer.from(JSON.stringify(creds)).toString('base64');
}

// Sends the session string as a "copy code" style button (the same native
// flow WhatsApp uses for OTP messages). This is NOT an officially supported
// message type for personal (non-Business API) accounts — different
// WhatsApp client versions may render it differently, or not at all — so
// the full session string is always also included as plain monospace text
// in the same message. If the button doesn't render on a given device, the
// text is still right there to copy by hand.
async function sendSessionCopyCard(sock, jid, sessionString) {
    const preview = sessionString.slice(0, 18) + '…' + sessionString.slice(-6);
    const bodyText =
        `🔑 *Your current SESSION_ID*\n\n` +
        `Tap "Copy session" below, or copy it manually:\n\n` +
        '```' + sessionString + '```';

    try {
        const content = {
            interactiveMessage: proto.Message.InteractiveMessage.create({
                body: proto.Message.InteractiveMessage.Body.create({ text: bodyText }),
                footer: proto.Message.InteractiveMessage.Footer.create({ text: `Session: ${preview}` }),
                nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                    buttons: [
                        proto.Message.InteractiveMessage.NativeFlowMessage.NativeFlowButton.create({
                            name: 'cta_copy',
                            buttonParamsJson: JSON.stringify({
                                display_text: 'Copy session',
                                id: 'copy_session_id',
                                copy_code: sessionString
                            })
                        })
                    ]
                })
            })
        };
        const msg = generateWAMessageFromContent(jid, content, { userJid: sock.user.id });
        await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
    } catch (err) {
        // Button send failed outright (older client, protocol change, etc.)
        // — fall back to a plain message so the session is never lost.
        console.log(`${C.y}⚠️  Interactive copy button failed (${err.message}) — sending as plain text instead.${C.r}`);
        await sock.sendMessage(jid, { text: bodyText });
    }
}

async function startBot() {
    console.log(logo);

    let hasSession;
    try {
        hasSession = await sessionManager.resolve();
    } catch (err) {
        console.log(`${C.r}❌ Session error: ${err.message}${C.r}`);
        console.log(`${C.y}⛔ Stopping — not generating a QR code.${C.r}`);
        process.exit(1);
    }
    const { state, saveCreds } = await useMultiFileAuthState(config.SESSION_DIR);
    const { version, isLatest, source } = await getWaVersion();
    console.log(`${C.c}📦 WhatsApp Web v${version ? version.join('.') : '(Baileys bundled default)'} (latest: ${isLatest}, source: ${source})${C.r}`);

    const sock = makeWASocket({
        ...(version ? { version } : {}), // never pass version: undefined — it would override Baileys' default
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        // Must match the browser fingerprint used by the session generator
        // (mega-mind-sessions/server.js) exactly. If the device fingerprint
        // used to link the session differs from the one used to reconnect,
        // WhatsApp treats it as a different/suspicious device and revokes
        // the session — this was the cause of repeated logouts.
        browser: ['Ubuntu', 'Chrome', '22.04.4'],
        markOnlineOnConnect: false,
        syncFullHistory: false,
        keepAliveIntervalMs: 30000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        generateHighQualityLinkPreview: false
    });

    const mega = new MegaHandler(sock, config);
    const presence = new PresenceManager(sock, config);
    mega.presence = presence; // accessible from command handlers as mega.presence
    const antiBug = new AntiBug(sock);
    const statusReactor = new StatusReactor(sock);
    const autoBlock = new AutoBlock(sock);
    const commandReactor = new CommandReactor(sock);
    const commandHandler = new CommandHandler(sock, config, mega, commandReactor);
    const groupEvents = new GroupEvents(sock);
    const antiDelete = new AntiDelete(sock);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !hasSession) {
            console.log(`${C.r}❌ No valid session — refusing to show QR code. Fix SESSION_ID in set.js and restart.${C.r}`);
        }

        if (connection === 'open') {
            reconnectAttempts = 0;
            connectionState.connected = true;
            connectionState.user = sock.user?.id || null;
            console.log(`${C.g}✅ ${config.BOT_NAME} connected${C.r}`);
            console.log(`${C.c}👤 ${sock.user?.name || 'Unknown'} (${sock.user?.id})${C.r}`);
            console.log(`${C.m}🛡️  AntiBug: ${config.ANTIBUG ? 'ON' : 'OFF'}  |  🔒 AutoBlock: ${config.AUTOBLOCK ? 'ON' : 'OFF'}  |  👁️ StatusView: ${config.STATUS_VIEW ? 'ON' : 'OFF'}  |  💯 StatusReact: ${config.STATUS_REACT ? 'ON' : 'OFF'}${C.r}`);
            console.log(`${C.m}🔧 Prefix: ${config.PREFIX}  |  ⚙️  Mode: ${config.MODE}${C.r}\n`);

            const ownerJid = config.OWNER_NUMBER ? `${config.OWNER_NUMBER}@s.whatsapp.net` : null;

            // Live "finishing setup" status: sends once, then edits the same
            // message every second with an elapsed-seconds counter while the
            // rest of this block runs, instead of going silent until
            // everything's done.
            let statusMsgKey = null;
            let counterInterval = null;
            let elapsedSeconds = 0;
            if (ownerJid) {
                try {
                    const sent = await sock.sendMessage(ownerJid, { text: '⏳ Connection established — finishing setup… 0s' });
                    statusMsgKey = sent.key;
                    counterInterval = setInterval(() => {
                        elapsedSeconds++;
                        sock.sendMessage(ownerJid, {
                            text: `⏳ Connection established — finishing setup… ${elapsedSeconds}s`,
                            edit: statusMsgKey
                        }).catch(() => {});
                    }, 1000);
                } catch (err) {
                    console.log(`${C.y}⚠️  Could not send connecting-status message: ${err.message}${C.r}`);
                }
            }

            // Set the bot's WhatsApp profile picture from assets/profile.png
            // (or BOT_IMAGE_URL) — OFF by default (config.AUTO_SET_PROFILE_PIC)
            // and, even when enabled, only ever runs once per process
            // (hasSetProfilePic), not on every reconnect.
            if (config.AUTO_SET_PROFILE_PIC && !hasSetProfilePic) {
                const image = mega.getBotImage();
                if (image) {
                    try {
                        await sock.updateProfilePicture(sock.user.id, Buffer.isBuffer(image) ? image : { url: image });
                        console.log(`${C.g}🖼️  Profile picture updated${C.r}`);
                    } catch (err) {
                        console.log(`${C.y}⚠️  Could not update profile picture: ${err.message}${C.r}`);
                    }
                }
                hasSetProfilePic = true;
            }

            await presence.applyGlobalPresence();
            console.log(`${C.m}📡 Presence mode: ${config.PRESENCE_MODE}${C.r}`);

            // Setup's done — stop the counter, finalize that message, and
            // (once per process, not on every reconnect) deliver the current
            // SESSION_ID as a tappable "copy" button.
            if (counterInterval) clearInterval(counterInterval);
            if (ownerJid && statusMsgKey) {
                try {
                    await sock.sendMessage(ownerJid, {
                        text: `✅ Connected in ${elapsedSeconds}s!`,
                        edit: statusMsgKey
                    });
                } catch (err) {
                    console.log(`${C.y}⚠️  Could not finalize connecting-status message: ${err.message}${C.r}`);
                }

                if (!hasSentSessionCard) {
                    hasSentSessionCard = true; // set before awaiting — never spam-retry this every reconnect
                    const sessionString = buildCurrentSessionString();
                    if (sessionString) {
                        await sendSessionCopyCard(sock, ownerJid, sessionString).catch((err) => {
                            console.log(`${C.y}⚠️  Could not send session card: ${err.message}${C.r}`);
                        });
                    }
                }
            }

            if (ownerJid) {
                const { header, footer, row } = require('./lib/style');
                let text = `${header(config, 'Online & Ready')}\n\n`;
                text += row('🔧', 'Prefix', config.PREFIX) + '\n';
                text += row('⚙️', 'Mode', config.MODE) + '\n';
                text += row('👤', 'Owner', config.OWNER_NAME) + '\n\n';
                text += `_Connected at ${new Date().toLocaleString()}_\n\n`;
                text += footer(config);

                mega.sendBranded(ownerJid, text.trim())
                    .catch((err) => console.log(`${C.y}⚠️  Could not send startup message: ${err.message}${C.r}`));
            }
        }

        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            connectionState.connected = false;
            connectionState.user = null;
            console.log(`${C.y}❌ Connection closed (code: ${code})${C.r}`);

            // Dead session — clear it and stop retrying
            if (DEAD_SESSION_CODES.includes(code)) {
                await clearSession();
                console.log(`${C.r}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.r}`);
                console.log(`${C.y}⚠️  Session is dead (code: ${code}).${C.r}`);
                console.log(`${C.g}👉 Get a new session from:${C.r}`);
                console.log(`${C.c}   https://mega-mind-sessions.onrender.com${C.r}`);
                console.log(`${C.g}👉 Paste it in .env as SESSION_ID=MEGA~...${C.r}`);
                console.log(`${C.g}👉 Then run: npm start${C.r}`);
                console.log(`${C.r}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${C.r}`);
                process.exit(0); // clean exit — no infinite loop
            }

            // Too many retries
            if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
                await clearSession();
                console.log(`${C.r}⛔ Too many reconnect attempts. Session cleared.${C.r}`);
                console.log(`${C.g}👉 Get a new session: https://mega-mind-sessions.onrender.com${C.r}`);
                process.exit(0);
            }

            reconnectAttempts++;
            // Jitter avoids a thundering herd when several bots/instances retry
            // on the same WhatsApp outage.
            const base = Math.min(3000 * reconnectAttempts, MAX_RECONNECT_DELAY_MS);
            const delay = Math.round(base * (0.8 + Math.random() * 0.4));
            console.log(`${C.y}🔄 Reconnecting in ${delay / 1000}s (attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...${C.r}`);
            setTimeout(startBot, delay);
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // Commands the owner types on their own phone can arrive as type
    // "append" instead of "notify" on some Baileys versions, and were being
    // dropped silently. Accept those too, but only when they are fresh, sent
    // by the owner's own account, and start with the prefix (so the bot's own
    // replies, which also show up as "append", are never re-processed).
    const seenAppend = new Set();
    const tsSeconds = (ts) => (ts && typeof ts === 'object' && ts.toNumber ? ts.toNumber() : Number(ts)) || 0;

    sock.ev.on('messages.upsert', async ({ messages: incoming, type }) => {
        if (config.DEBUG) console.log(`${C.c}🐛 messages.upsert fired — type: ${type}, count: ${incoming.length}${C.r}`);
        let messages = incoming;
        if (type !== 'notify') {
            const nowSec = Date.now() / 1000;
            messages = incoming.filter((m) =>
                m.message &&
                m.key?.fromMe &&
                !seenAppend.has(m.key.id) &&
                nowSec - tsSeconds(m.messageTimestamp) < 60 &&
                getText(m).startsWith(config.PREFIX)
            );
            if (!messages.length) {
                if (config.DEBUG) console.log(`${C.y}🐛 Ignored — type "${type}" is not "notify"${C.r}`);
                return;
            }
            for (const m of messages) {
                seenAppend.add(m.key.id);
                if (seenAppend.size > 500) seenAppend.delete(seenAppend.values().next().value);
            }
            if (config.DEBUG) console.log(`${C.g}🐛 Accepted ${messages.length} fresh owner command(s) delivered as "${type}"${C.r}`);
        }

        for (const m of messages) {
            if (!m.message) {
                if (config.DEBUG) console.log(`${C.y}🐛 Skipped — message has no .message payload (key: ${JSON.stringify(m.key)})${C.r}`);
                continue;
            }

            if (m.key.remoteJid === 'status@broadcast') {
                // Fire-and-forget: viewing/reacting to a status is a network
                // round-trip that shouldn't block the rest of this batch
                // (real chat messages arriving alongside a burst of status
                // updates would otherwise queue up behind it). The dedupe
                // check inside handle() runs synchronously before any
                // await, so this stays race-safe even unawaited.
                statusReactor.handle(m).catch((err) => {
                    console.error('Status handler error:', err.message);
                });
                continue;
            }

            // Note: we do NOT skip fromMe messages here. The bot is linked
            // to the owner's own number, so commands sent from that same
            // number (the normal way to control a self-hosted bot) arrive
            // as fromMe: true. Permission checks in megaHandler.checkAccess
            // already correctly identify the owner by phone number.

            if (isRevokeMessage(m)) {
                await antiDelete.handleRevoke(m);
                continue;
            }

            const wasFlagged = await antiBug.handle(m);
            if (wasFlagged) continue;

            if (!m.key.remoteJid.endsWith('@g.us')) {
                await autoBlock.checkUser(m.key.remoteJid);
            }

            const parsed = parseMessage(m, config.PREFIX, sock.user?.id);
            db.recordMessage(parsed.sender);
            if (config.DEBUG) {
                console.log(`${C.c}🐛 From: ${parsed.sender} | jid: ${parsed.jid} | fromMe: ${m.key.fromMe} | text: "${parsed.text}" | isCommand: ${parsed.isCommand} | command: ${parsed.command}${C.r}`);
            }

            const afk = db.getAFK(parsed.sender);
            if (afk) db.removeAFK(parsed.sender);

            antiDelete.remember(parsed);

            const linkHandled = await groupEvents.checkAntiLink(parsed);
            if (linkHandled) continue;

            const forwardHandled = await groupEvents.checkAntiForward(parsed);
            if (forwardHandled) continue;

            // "Reply with a number" menu navigation — only applies when the
            // chat has a pending menu (sent by .menu) and the message isn't
            // itself a command.
            if (!parsed.isCommand) {
                const selection = menuState.resolve(parsed.jid, parsed.text);
                if (selection) {
                    menuState.set(parsed.jid, CATEGORIES); // keep numbers/0 working after each view
                    const text = selection.key === '__main'
                        ? renderMainMenu(config, m.pushName, commandHandler)
                        : renderCategory(selection, config, commandHandler);
                    await mega.sendBranded(parsed.jid, text, m);
                    continue;
                }
            }

            if (parsed.isCommand) {
                if (config.DEBUG) {
                    const found = commandHandler.getCommand(parsed.command);
                    console.log(`${C.c}🐛 Dispatching "${parsed.command}" — registered: ${Boolean(found)}${C.r}`);
                }
                presence.simulate(parsed.jid); // fire-and-forget, never blocks the reply
                // Not awaited: a slow command (a download can take minutes)
                // must not hold up every other message behind it.
                commandHandler.dispatch(parsed).catch((err) => {
                    // last-resort net so a bug anywhere in the dispatch path
                    // logs loudly instead of just going silent.
                    console.error(`${C.r}❌ Dispatch error for "${parsed.command}":${C.r}`, err);
                });
            }
        }
    });

    sock.ev.on('group-participants.update', async (update) => {
        await groupEvents.handleParticipantsUpdate(update);
    });
}

function isRevokeMessage(m) {
    const protocolMessage = m.message?.protocolMessage;
    if (!protocolMessage) return false;
    try {
        const { proto } = require('@whiskeysockets/baileys');
        const REVOKE = proto?.Message?.ProtocolMessage?.Type?.REVOKE;
        if (REVOKE !== undefined) return protocolMessage.type === REVOKE;
    } catch {}
    return protocolMessage.type === 0;
}

startBot().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});

process.on('unhandledRejection', (err) => {
    console.error('Unhandled rejection:', err);
});

// Keep serving instead of dying on a stray async error from a single command.
// The socket lifecycle has its own recovery; exiting here would drop every
// group until the host restarts the process.
process.on('uncaughtException', (err) => {
    console.error('Uncaught exception (process kept alive):', err);
});

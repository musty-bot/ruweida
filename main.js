import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import qrcode from 'qrcode';
import pino from 'pino';
import Database from 'better-sqlite3';
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';

import { openFeedDb } from './db.js';
import { useSqliteAuthState } from './authStore.js';
import { createStatusViewer } from './statusViewer.js';
import { PairingManager } from './pairing.js';
import { createDashboard } from './dashboard.js';

const env = process.env;
const port = Number(env.PORT || 3000);
const host = env.HOST || '0.0.0.0';
const burners = (env.BURNERS || 'you').split(',').map(v => v.trim()).filter(Boolean);
const parseNumber = (name, fallback) => Number(env[name] ?? fallback);
const config = {
  burners,
  statusDailyCap: parseNumber('STATUS_DAILY_CAP', 5),
  statusPerContactDailyCap: parseNumber('STATUS_PER_CONTACT_DAILY_CAP', 1),
  statusDelayMinMs: parseNumber('STATUS_DELAY_MIN_MS', 30000),
  statusDelayMaxMs: parseNumber('STATUS_DELAY_MAX_MS', 120000),
  statusQuietStart: parseNumber('STATUS_QUIET_START', 23),
  statusQuietEnd: parseNumber('STATUS_QUIET_END', 7),
  statusReact: env.STATUS_REACT !== 'false',
  statusReactProbability: Number(env.STATUS_REACT_PROBABILITY ?? 0.7),
  statusReactDelayMinMs: parseNumber('STATUS_REACT_DELAY_MIN_MS', 2000),
  statusReactDelayMaxMs: parseNumber('STATUS_REACT_DELAY_MAX_MS', 15000),
  statusReactEmojis: (env.STATUS_REACT_EMOJIS || '❤️,🔥,👏,💯,😂,😮,👍,🙌,✨,🤩').split(','),
  statusReactDailyCap: parseNumber('STATUS_REACT_DAILY_CAP', 3),
  dashUsers: env.DASH_USERS || 'owner:admin',
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  pairingTimeoutMs: parseNumber('PAIRING_TIMEOUT_MS', 180000),
  pairingRateLimitPerHour: parseNumber('PAIRING_RATE_LIMIT_PER_HOUR', 3)
};

const feedDb = openFeedDb('ruweida.db');
const sessionDb = new Database('sessions.db');
sessionDb.pragma('journal_mode = WAL');
sessionDb.pragma('busy_timeout = 5000');
const pairing = new PairingManager({
  timeoutMs: config.pairingTimeoutMs,
  rateLimitPerHour: config.pairingRateLimitPerHour
});
const logger = pino({ level: 'silent' });
const viewer = createStatusViewer({ feedDb, config });
const sockets = new Map();
const restartTimers = new Map();
const attempts = new Map();

const upsertBurner = feedDb.prepare(`
  INSERT INTO burners(source,display_name,joined_at,last_seen,paired_at,pairing_method,needs_repair)
  VALUES (@source,@display_name,@joined_at,@last_seen,@paired_at,@pairing_method,@needs_repair)
  ON CONFLICT(source) DO UPDATE SET
    display_name=excluded.display_name,
    last_seen=excluded.last_seen,
    paired_at=COALESCE(excluded.paired_at,burners.paired_at),
    pairing_method=COALESCE(excluded.pairing_method,burners.pairing_method),
    needs_repair=excluded.needs_repair
`);

function isPaused() {
  return fs.existsSync('KILL');
}

function teardown(source) {
  const sock = sockets.get(source);
  if (!sock) return;
  sock.ev.removeAllListeners();
  try { sock.end(undefined); } catch {}
  sockets.delete(source);
}

async function createSocket(source, pairingMode = false) {
  teardown(source);
  const authPath = `auth_${source}.db`;
  const { state, saveCreds } = await useSqliteAuthState({ dbPath: authPath });
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    auth: state,
    version,
    logger,
    browser: Browsers.macOS(source),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async () => ({ conversation: '' })
  });
  sockets.set(source, sock);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async update => {
    if (isPaused()) return;
    try { await viewer.handle(sock, source, update); }
    catch (error) { logger.error({ error: error?.message }, 'status handler failed'); }
  });

  sock.ev.on('connection.update', async update => {
    if (update.qr && pairingMode === true) {
      const qr = await qrcode.toDataURL(update.qr);
      pairing.setState(source, 'qr', { qr, code: null });
    }
    if (update.connection === 'open') {
      attempts.set(source, 0);
      pairing.setState(source, 'paired');
      upsertBurner.run({
        source,
        display_name: source,
        joined_at: Date.now(),
        last_seen: Date.now(),
        paired_at: Date.now(),
        pairing_method: pairingMode === 'code' ? 'code' : pairingMode ? 'qr' : 'existing',
        needs_repair: 0
      });
      try { if (!pairingMode) await sock.sendPresenceUpdate('unavailable'); } catch {}
    }
    if (update.connection === 'close') {
      const error = update.lastDisconnect?.error;
      const statusCode = error?.output?.statusCode;
      if (pairingMode) pairing.setState(source, 'disconnected');
      upsertBurner.run({
        source,
        display_name: source,
        joined_at: Date.now(),
        last_seen: Date.now(),
        paired_at: null,
        pairing_method: pairingMode === 'code' ? 'code' : pairingMode ? 'qr' : 'existing',
        needs_repair: statusCode === 401 ? 1 : 0
      });
      teardown(source);
      if (isPaused()) return;
      if (statusCode === 401 || statusCode === DisconnectReason.loggedOut) return;
      if (statusCode === 405) return;
      if (statusCode === 463) return;
      if (statusCode === 403) {
        const expire = error?.data?.expire;
        const wait = expire ? Math.max(0, Number(expire) - Date.now()) : 3600000;
        restartTimers.set(source, setTimeout(() => createSocket(source).catch(() => {}), wait));
        return;
      }
      if (statusCode === 515) {
        await createSocket(source);
        return;
      }
      const attempt = attempts.get(source) || 0;
      attempts.set(source, attempt + 1);
      const delay = Math.min(5000 * 2 ** attempt + crypto.randomInt(5000), 300000);
      restartTimers.set(source, setTimeout(() => createSocket(source).catch(() => {}), delay));
    }
  });

  return sock;
}

async function startExisting(source) {
  if (isPaused()) return;
  if (!fs.existsSync(`auth_${source}.db`)) {
    upsertBurner.run({
      source, display_name: source, joined_at: Date.now(), last_seen: null,
      paired_at: null, pairing_method: null, needs_repair: 0
    });
    return;
  }
  await createSocket(source);
}

const pairingActions = {
  start: async source => createSocket(source, true),
  startCode: async (source, phoneNumber) => {
    const sock = await createSocket(source, 'code');
    const code = await sock.requestPairingCode(phoneNumber);
    pairing.setState(source, 'code', { code, qr: null });
  },
  cancel: source => teardown(source),
  reset: source => {
    teardown(source);
    const authPath = `auth_${source}.db`;
    for (const suffix of ['', '-shm', '-wal']) {
      try { fs.rmSync(authPath + suffix); } catch {}
    }
    feedDb.prepare('UPDATE burners SET needs_repair=0,paired_at=NULL WHERE source=?').run(source);
  }
};

const app = createDashboard({
  feedDb,
  sessionDb,
  config,
  pairing,
  pairingActions,
  burnerManager: { startExisting, teardown }
});

app.listen(port, host, () => {
  console.log(`Dashboard on ${host}:${port}`);
});

for (const source of burners) {
  startExisting(source).catch(error => logger.error({ error: error?.message }, 'socket start failed'));
}

fs.watch(process.cwd(), (_event, filename) => {
  if (filename !== 'KILL') return;
  if (isPaused()) {
    for (const source of burners) teardown(source);
  } else {
    for (const source of burners) startExisting(source).catch(() => {});
  }
});

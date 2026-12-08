import express from 'express';
import session from 'express-session';
import qrcode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';

class SqliteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expires INTEGER NOT NULL
    )`);
  }
  get(sid, callback) {
    const row = this.db.prepare('SELECT sess,expires FROM sessions WHERE sid=?').get(sid);
    if (!row || row.expires < Date.now()) return callback(null, null);
    try { callback(null, JSON.parse(row.sess)); } catch (error) { callback(error); }
  }
  set(sid, sess, callback) {
    try {
      const maxAge = sess.cookie?.maxAge;
      const expires = maxAge ? Date.now() + maxAge : Date.now() + 86400000;
      this.db.prepare(
        'INSERT INTO sessions(sid,sess,expires) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess,expires=excluded.expires'
      ).run(sid, JSON.stringify(sess), expires);
      callback?.();
    } catch (error) { callback?.(error); }
  }
  destroy(sid, callback) {
    try { this.db.prepare('DELETE FROM sessions WHERE sid=?').run(sid); callback?.(); }
    catch (error) { callback?.(error); }
  }
  touch(sid, sess, callback) {
    this.set(sid, sess, callback);
  }
}

function parseUsers(value) {
  const users = {};
  for (const item of (value || '').split(',')) {
    const parts = item.trim().split(':');
    if (parts.length >= 2) {
      users[parts[0]] = {
        role: parts[1],
        source: parts[2] || (parts[1] === 'admin' ? null : parts[0])
      };
    }
  }
  return users;
}

const esc = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createDashboard({ feedDb, sessionDb, config, pairing, pairingActions, burnerManager }) {
  const app = express();
  const users = parseUsers(config.dashUsers);
  app.disable('x-powered-by');
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(session({
    name: 'ruweida.sid',
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: new SqliteSessionStore(sessionDb),
    cookie: { httpOnly: true, sameSite: 'lax', maxAge: 86400000 }
  }));

  const requireAuth = (req, res, next) => req.session.user ? next() : res.redirect('/login');
  const requireAdmin = (req, res, next) =>
    req.session.user?.role === 'admin' ? next() : res.status(403).send('Forbidden');

  const layout = (title, body, user) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} // Ruweida</title><link rel="stylesheet" href="/assets/theme.css"></head>
<body><div class="shell"><header class="topbar"><div class="logo">RUWEIDA</div>
${user ? `<nav><a href="/feed">FEED</a><a href="/pair">PAIR</a>${user.role === 'admin' ? '<a href="/admin">ADMIN</a>' : ''}</nav><div class="user">${esc(user.username)}</div>` : ''}
</header><main>${body}</main><footer>RUWEIDA v1.0 <span>POWERED BY MUSTY CORPORATIONS</span></footer></div></body></html>`;

  app.get('/assets/theme.css', (_req, res) => {
    res.type('css').send(fs.readFileSync(path.join(process.cwd(), 'theme.css'), 'utf8'));
  });
  app.get('/', (_req, res) => res.redirect('/feed'));
  app.get('/login', (req, res) => {
    if (req.session.user) return res.redirect('/feed');
    res.send(layout('LOGIN', `<section class="panel login-panel"><h1>ACCESS TERMINAL</h1>
      <form method="post" action="/login"><label>USERNAME<input name="username" autocomplete="username" required></label>
      <label>PASSWORD<input name="password" type="password" autocomplete="current-password" required></label>
      ${req.query.error ? '<p class="error">ACCESS DENIED</p>' : ''}
      <button type="submit">AUTHENTICATE</button></form></section>`, null));
  });
  app.post('/login', (req, res) => {
    const username = String(req.body.username || '').trim();
    const account = users[username];
    if (!account || req.body.password !== '5662') return res.redirect('/login?error=1');
    req.session.user = { username, role: account.role, source: account.source };
    res.redirect('/feed');
  });
  app.post('/logout', (req, res) => req.session.destroy(() => res.redirect('/login')));

  app.get('/feed', requireAuth, (req, res) => {
    const user = req.session.user;
    let burners = feedDb.prepare('SELECT * FROM burners ORDER BY source').all();
    if (user.role !== 'admin') burners = burners.filter(row => row.source === user.source);
    if (burners.length === 0) {
      burners = (config.burners || []).map(source => ({ source, display_name: source, last_seen: null, needs_repair: 0 }));
      if (user.role !== 'admin') burners = burners.filter(row => row.source === user.source);
    }
    const cards = burners.map(row => {
      const count = feedDb.prepare('SELECT COUNT(*) AS n FROM statuses WHERE source=?').get(row.source).n;
      const age = row.last_seen ? Date.now() - row.last_seen : Infinity;
      const health = age < 600000 ? 'green' : age < 3600000 ? 'yellow' : 'red';
      return `<article class="panel burner-card"><div class="corner"></div>
        <div class="health ${health}"></div><h2>${esc(row.display_name || row.source)}</h2>
        <p><b>${count}</b> STATUS EVENTS</p>${row.needs_repair ? '<span class="badge">▲ RE-PAIR</span>' : ''}
        <a class="outline" href="/feed/burner/${encodeURIComponent(row.source)}">OPEN</a></article>`;
    }).join('');
    res.send(layout('FEED', `<h1>BURNNER NETWORK</h1><div class="grid">${cards}</div>`, user));
  });

  app.get('/feed/burner/:source', requireAuth, (req, res) => {
    const user = req.session.user;
    if (user.role !== 'admin' && user.source !== req.params.source) return res.status(403).send('Forbidden');
    const rows = feedDb.prepare('SELECT * FROM statuses WHERE source=? ORDER BY viewed_at DESC LIMIT 200').all(req.params.source);
    const stats = feedDb.prepare('SELECT COUNT(*) AS total, COUNT(DISTINCT participant) AS contacts FROM statuses WHERE source=?').get(req.params.source);
    const items = rows.map(row => `<tr><td>${esc(row.kind)}</td><td>${esc(row.participant)}</td><td>${esc(row.text || '—')}</td><td>${esc(row.reaction || '')}</td><td>${row.viewed_at ? new Date(row.viewed_at).toLocaleString() : ''}</td></tr>`).join('');
    res.send(layout(`BURNER ${req.params.source}`, `<h1>${esc(req.params.source)} // PROFILE</h1>
      <div class="stats"><div class="panel"><b>${stats.total}</b><span>VIEWS</span></div><div class="panel"><b>${stats.contacts}</b><span>CONTACTS</span></div></div>
      <div class="panel table-wrap"><table><thead><tr><th>TYPE</th><th>CONTACT</th><th>TEXT</th><th>REACT</th><th>VIEWED</th></tr></thead><tbody>${items || '<tr><td colspan="5">NO EVENTS</td></tr>'}</tbody></table></div>`, user));
  });

  app.get('/feed/contact/:jid', requireAuth, (req, res) => {
    const user = req.session.user;
    let rows;
    if (user.role === 'admin') rows = feedDb.prepare('SELECT * FROM statuses WHERE participant=? ORDER BY viewed_at DESC').all(req.params.jid);
    else rows = feedDb.prepare('SELECT * FROM statuses WHERE participant=? AND source=? ORDER BY viewed_at DESC').all(req.params.jid, user.source);
    const items = rows.map(row => `<tr><td>${esc(row.source)}</td><td>${esc(row.kind)}</td><td>${esc(row.text || '—')}</td><td>${esc(row.reaction || '')}</td><td>${new Date(row.viewed_at).toLocaleString()}</td></tr>`).join('');
    res.send(layout('CONTACT', `<h1>CONTACT // ${esc(req.params.jid)}</h1><div class="panel table-wrap"><table><tbody>${items || '<tr><td colspan="5">NO EVENTS</td></tr>'}</tbody></table></div>`, user));
  });

  app.get('/pair', requireAuth, (req, res) => {
    const user = req.session.user;
    let burners = config.burners;
    if (user.role !== 'admin') burners = burners.filter(source => source === user.source);
    const cards = burners.map(source => `<article class="panel pair-card"><h2>${esc(source)}</h2><a class="outline" href="/pair/${encodeURIComponent(source)}">PAIR</a></article>`).join('');
    res.send(layout('PAIR', `<h1>DEVICE PAIRING</h1><div class="grid">${cards}</div>`, user));
  });

  app.get('/pair/:botId', requireAuth, (req, res) => {
    const user = req.session.user;
    const botId = req.params.botId;
    if (user.role !== 'admin' && user.source !== botId) return res.status(403).send('Forbidden');
    res.send(layout(`PAIR ${botId}`, `<h1>${esc(botId)} // PAIRING</h1>
      <div class="tabs"><button id="qr-tab" class="outline">QR</button><button id="code-tab" class="outline">CODE</button></div>
      <section class="panel pairing-panel"><div id="pair-state">IDLE</div><img id="qr" alt="Pairing QR"><pre id="code"></pre></section>
      <div class="actions"><button id="start" class="outline">START PAIRING</button><button id="cancel" class="outline danger">CANCEL</button></div>
      <script>
      const bot=${JSON.stringify(botId)};
      const set=(id,v)=>document.getElementById(id).textContent=v||'';
      document.getElementById('start').onclick=async()=>{const r=await fetch('/pair/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({botId:bot})});set('pair-state',r.status===202?'CONNECTING':'DENIED');};
      document.getElementById('code-tab').onclick=async()=>{const phone=window.prompt('BURNER PHONE NUMBER (COUNTRY CODE, DIGITS ONLY)');if(!phone)return;const r=await fetch('/pair/code',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({botId:bot,phone})});set('pair-state',r.status===202?'CODE READY':'DENIED');};
      document.getElementById('cancel').onclick=()=>fetch('/pair/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({botId:bot})});
      const es=new EventSource('/pair/events/'+encodeURIComponent(bot));
      es.onmessage=e=>{const d=JSON.parse(e.data);set('pair-state',d.state.toUpper ? d.state.toUpperCase() : d.state);document.getElementById('qr').style.display=d.qr?'block':'none';if(d.qr)document.getElementById('qr').src=d.qr;set('code',d.code);};
      </script>`, user));
  });

  app.post('/pair/start', requireAuth, async (req, res) => {
    const user = req.session.user;
    const botId = String(req.body.botId || '');
    if (user.role !== 'admin' && user.source !== botId) return res.status(403).json({ error: 'Forbidden' });
    if (!pairing.canStart(botId)) return res.status(429).json({ error: 'Rate limit' });
    pairing.registerStart(botId);
    try {
      await pairingActions.start(botId);
      res.status(202).json({ state: 'connecting' });
    } catch (error) {
      pairing.setState(botId, 'error', { error: error.message });
      res.status(500).json({ error: 'Pairing failed' });
    }
  });
  app.post('/pair/code', requireAuth, async (req, res) => {
    const user = req.session.user;
    const botId = String(req.body.botId || '');
    const phone = String(req.body.phone || '').replace(/\D/g, '');
    if (user.role !== 'admin' && user.source !== botId) return res.status(403).json({ error: 'Forbidden' });
    if (!/^\d{8,15}$/.test(phone)) return res.status(400).json({ error: 'Invalid phone number' });
    if (!pairing.canStart(botId)) return res.status(429).json({ error: 'Rate limit' });
    pairing.registerStart(botId);
    try {
      await pairingActions.startCode(botId, phone);
      res.status(202).json({ state: 'code' });
    } catch (error) {
      pairing.setState(botId, 'error', { error: error.message });
      res.status(500).json({ error: 'Pairing failed' });
    }
  });
  app.post('/pair/cancel', requireAuth, (req, res) => {
    const user = req.session.user;
    const botId = String(req.body.botId || '');
    if (user.role !== 'admin' && user.source !== botId) return res.status(403).send('Forbidden');
    pairing.cancel(botId);
    pairingActions.cancel(botId);
    res.status(204).end();
  });
  app.post('/pair/reset', requireAuth, requireAdmin, (req, res) => {
    const botId = String(req.body.botId || '');
    pairingActions.reset(botId);
    res.status(204).end();
  });
  app.get('/pair/events/:botId', requireAuth, (req, res) => {
    const user = req.session.user;
    const botId = req.params.botId;
    if (user.role !== 'admin' && user.source !== botId) return res.status(403).send('Forbidden');
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }).flushHeaders();
    const send = () => res.write(`data: ${JSON.stringify(pairing.getState(botId))}\n\n`);
    send();
    const timer = setInterval(() => { res.write(': keep-alive\n\n'); send(); }, 20000);
    req.on('close', () => clearInterval(timer));
  });

  app.get('/admin', requireAuth, requireAdmin, (_req, res) => {
    res.send(layout('ADMIN', `<h1>MAINTENANCE</h1><section class="panel"><button id="run" class="outline">RUN MAINTENANCE</button>
      <p class="terminal">SINGLE-PROCESS CONTROL // ${esc(config.burners.join(' · '))}</p></section>
      <script>document.getElementById('run').onclick=()=>fetch('/admin/maintenance/run',{method:'POST'}).then(r=>alert(r.ok?'RUNNING':'FAILED'));</script>`, _req.session.user));
  });
  app.post('/admin/maintenance/run', requireAuth, requireAdmin, (_req, res) => {
    feedDb.prepare('DELETE FROM statuses WHERE viewed_at < ?').run(Date.now() - 90 * 86400000);
    res.status(202).json({ state: 'running' });
  });

  return app;
}

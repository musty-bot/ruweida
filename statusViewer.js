import crypto from 'node:crypto';

const dayStart = () => Math.floor(Date.now() / 86400000) * 86400000;

export function createStatusViewer({ feedDb, config }) {
  const viewCounts = new Map();
  const reactionCounts = new Map();

  const countFor = (map, key) => {
    const entry = map.get(key);
    if (!entry || entry.day !== dayStart()) {
      map.set(key, { day: dayStart(), count: 0 });
      return 0;
    }
    return entry.count;
  };
  const bump = (map, key) => {
    const day = dayStart();
    const entry = map.get(key);
    const next = !entry || entry.day !== day ? 1 : entry.count + 1;
    map.set(key, { day, count: next });
  };
  const randomBetween = (min, max) => min + crypto.randomInt(Math.max(1, max - min + 1));
  const inQuietHours = () => {
    const hour = new Date().getHours();
    const start = config.statusQuietStart;
    const end = config.statusQuietEnd;
    return start > end ? hour >= start || hour < end : hour >= start && hour < end;
  };
  const insertStatus = feedDb.prepare(`
    INSERT INTO statuses (id,source,participant,kind,text,posted_at,viewed_at,reaction,key_json)
    VALUES (@id,@source,@participant,@kind,@text,@posted_at,@viewed_at,@reaction,@key_json)
    ON CONFLICT(id,source) DO NOTHING
  `);

  return {
    async handle(sock, source, update) {
      if (!Array.isArray(update.messages)) return;
      for (const message of update.messages) {
        if (message.key?.remoteJid !== 'status@broadcast') continue;
        if (inQuietHours()) continue;

        const participant = message.key.participant || message.participant || message.key.remoteJid;
        if (!participant || participant === 'status@broadcast') continue;
        const id = message.key.id;
        if (!id) continue;

        if (countFor(viewCounts, `${source}:total`) >= config.statusDailyCap) continue;
        if (countFor(viewCounts, `${source}:${participant}`) >= config.statusPerContactDailyCap) continue;
        if (feedDb.prepare('SELECT 1 FROM statuses WHERE id=? AND source=?').get(id, source)) continue;

        const delay = randomBetween(config.statusDelayMinMs, config.statusDelayMaxMs);
        await new Promise(resolve => setTimeout(resolve, delay));
        if (inQuietHours()) continue;

        const key = {
          remoteJid: 'status@broadcast',
          id,
          participant
        };
        await sock.readMessages([key]);
        bump(viewCounts, `${source}:total`);
        bump(viewCounts, `${source}:${participant}`);

        const raw = message.message || {};
        let kind = 'unknown';
        let text = null;
        if (raw.conversation) { kind = 'text'; text = raw.conversation; }
        else if (raw.extendedTextMessage?.text) { kind = 'text'; text = raw.extendedTextMessage.text; }
        else if (raw.imageMessage) kind = 'image';
        else if (raw.videoMessage) kind = 'video';
        else if (raw.audioMessage) kind = 'audio';

        let reaction = null;
        if (config.statusReact &&
            countFor(reactionCounts, `${source}:total`) < config.statusReactDailyCap &&
            Math.random() < config.statusReactProbability) {
          const reactionDelay = randomBetween(config.statusReactDelayMinMs, config.statusReactDelayMaxMs);
          await new Promise(resolve => setTimeout(resolve, reactionDelay));
          reaction = config.statusReactEmojis[crypto.randomInt(config.statusReactEmojis.length)];
          await sock.sendMessage('status@broadcast', {
            react: { text: reaction, key }
          });
          bump(reactionCounts, `${source}:total`);
        }

        insertStatus.run({
          id,
          source,
          participant,
          kind,
          text,
          posted_at: message.messageTimestamp ? Number(message.messageTimestamp) * 1000 : Date.now(),
          viewed_at: Date.now(),
          reaction,
          key_json: JSON.stringify(key)
        });
      }
    }
  };
}

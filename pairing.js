import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';

export class PairingManager extends EventEmitter {
  constructor({ timeoutMs, rateLimitPerHour }) {
    super();
    this.timeoutMs = timeoutMs;
    this.rateLimitPerHour = rateLimitPerHour;
    this.sessions = new Map();
  }

  canStart(botId) {
    const now = Date.now();
    const attempts = this.sessions.get(botId)?.attempts || [];
    const recent = attempts.filter(time => now - time < 3600000);
    return recent.length < this.rateLimitPerHour;
  }

  registerStart(botId) {
    const session = this.sessions.get(botId) || { attempts: [], state: 'idle', listeners: new Set() };
    session.attempts.push(Date.now());
    session.state = 'connecting';
    session.updatedAt = Date.now();
    this.sessions.set(botId, session);
  }

  setState(botId, state, extra = {}) {
    const session = this.sessions.get(botId) || { attempts: [], listeners: new Set() };
    Object.assign(session, extra, { state, updatedAt: Date.now() });
    this.sessions.set(botId, session);
  }

  getState(botId) {
    const session = this.sessions.get(botId);
    return session ? {
      state: session.state,
      qr: session.qr,
      code: session.code,
      error: session.error,
      updatedAt: session.updatedAt
    } : { state: 'idle', updatedAt: null };
  }

  cancel(botId) {
    this.setState(botId, 'cancelled');
  }

  destroy(botId) {
    const session = this.sessions.get(botId);
    if (session?.timer) clearTimeout(session.timer);
    this.sessions.delete(botId);
  }

  randomToken() {
    return crypto.randomBytes(16).toString('hex');
  }
}

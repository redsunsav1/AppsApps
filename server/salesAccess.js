import { createHash, randomBytes, randomInt } from 'node:crypto';

const path = '/api/sales';
const challengeCookie = 'kp_sales_login';
const sessionCookie = 'kp_sales_session';
const codeLifetime = 10 * 60 * 1000;
const sessionLifetime = 8 * 60 * 60 * 1000;
const digest = value => createHash('sha256').update(value).digest('hex');
const newToken = () => randomBytes(32).toString('hex');
const validId = value => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value);
const validToken = value => /^[a-f0-9]{64}$/.test(value);

export async function initSalesAccess(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS sales_admin_access (
      telegram_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS sales_login_codes (
      browser_hash TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sales_login_telegram ON sales_login_codes (telegram_id, expires_at);
    CREATE TABLE IF NOT EXISTS sales_web_sessions (
      token_hash TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, user_id INTEGER NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);
}

export function registerSalesAccess(app, { pool, transaction, findActor, ownerId, pinOk, pinRequired, readCookie, sendCode, audit, limitStart, limitVerify }) {
  const cookies = { httpOnly: true, secure: process.env.NODE_ENV !== 'development', sameSite: 'strict', path };
  const wrap = handler => async (req, res, next) => {
    try { await handler(req, res, next); }
    catch (error) { next(error); }
  };

  async function eligible(telegramId) {
    const owner = telegramId === ownerId();
    if (!owner) {
      const grant = await pool.query('SELECT 1 FROM sales_admin_access WHERE telegram_id = $1', [telegramId]);
      if (!grant.rowCount) return null;
    }
    const actor = await findActor(telegramId);
    return actor?.is_admin ? { actor, owner, telegramId } : null;
  }

  app.use(path, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && !['GET', 'HEAD'].includes(req.method)) {
      return res.status(403).json({ error: 'Откройте кабинет на сайте PartnerBuild' });
    }
    next();
  });

  app.get(path + '/auth/options', (_req, res) => res.json({ pinRequired: pinRequired() }));

  app.post(path + '/auth/start', limitStart, wrap(async (req, res) => {
    const telegramId = req.body?.telegramId;
    if (!validId(telegramId)) return res.status(400).json({ error: 'Введите числовой Telegram ID' });
    const token = newToken();
    const code = String(randomInt(100000, 1000000));
    const access = await eligible(telegramId);
    let created = false;
    if (access) {
      created = await transaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1), 736104)', [telegramId]);
        await client.query('DELETE FROM sales_login_codes WHERE expires_at <= NOW()');
        const recent = await client.query(`
          SELECT 1 FROM sales_login_codes WHERE telegram_id = $1 AND expires_at > NOW() + INTERVAL '9 minutes'
        `, [telegramId]);
        if (recent.rowCount) return false;
        await client.query(`
          INSERT INTO sales_login_codes (browser_hash, telegram_id, code_hash, expires_at)
          VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes')
        `, [digest(token), telegramId, digest(token + code)]);
        return true;
      });
    }
    if (created || !validToken(readCookie(req, challengeCookie))) {
      res.cookie(challengeCookie, token, { ...cookies, maxAge: codeLifetime });
    }
    if (created) void sendCode(telegramId, code).catch(() => {});
    res.json({ ok: true });
  }));

  app.post(path + '/auth/verify', limitVerify, wrap(async (req, res) => {
    const token = readCookie(req, challengeCookie);
    const code = req.body?.code;
    if (!validToken(token) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Запросите код и введите шесть цифр' });
    }
    const browserHash = digest(token);
    const result = await pool.query(`
      DELETE FROM sales_login_codes
      WHERE browser_hash = $1 AND code_hash = $2 AND expires_at > NOW() AND attempts < 5
      RETURNING telegram_id
    `, [browserHash, digest(token + code)]);
    if (!result.rowCount) {
      await pool.query('UPDATE sales_login_codes SET attempts = attempts + 1 WHERE browser_hash = $1 AND attempts < 5', [browserHash]);
      return res.status(401).json({ error: 'Код неверный или истёк. При необходимости запросите новый' });
    }
    res.clearCookie(challengeCookie, cookies);
    const access = await eligible(result.rows[0].telegram_id);
    if (!access || !pinOk(req)) {
      return res.status(403).json({ error: 'Вход отклонён. Проверьте доступ и PIN, затем запросите новый код' });
    }
    const session = newToken();
    await transaction(async client => {
      await client.query('DELETE FROM sales_web_sessions WHERE expires_at <= NOW()');
      await client.query(`
        INSERT INTO sales_web_sessions (token_hash, telegram_id, user_id, expires_at)
        VALUES ($1, $2, $3, NOW() + INTERVAL '8 hours')
      `, [digest(session), access.telegramId, access.actor.id]);
    });
    res.cookie(sessionCookie, session, { ...cookies, maxAge: sessionLifetime });
    audit(access.actor, 'sales.web_login', 'user', access.actor.id);
    res.json({ owner: access.owner });
  }));

  app.use(path, wrap(async (req, res, next) => {
    const token = readCookie(req, sessionCookie);
    if (validToken(token)) {
      const session = (await pool.query(`
        SELECT telegram_id, user_id FROM sales_web_sessions WHERE token_hash = $1 AND expires_at > NOW()
      `, [digest(token)])).rows[0];
      const access = session && await eligible(session.telegram_id);
      if (access && access.actor.id === session.user_id) {
        req.salesAccess = access;
        return next();
      }
    }
    res.status(401).json({ error: 'Войдите в кабинет продаж' });
  }));

  app.get(path + '/auth/session', (req, res) => res.json({ owner: req.salesAccess.owner }));
  app.post(path + '/auth/logout', wrap(async (req, res) => {
    await pool.query('DELETE FROM sales_web_sessions WHERE token_hash = $1', [digest(readCookie(req, sessionCookie))]);
    res.clearCookie(sessionCookie, cookies).json({ ok: true });
  }));

  const ownerOnly = handler => wrap(async (req, res) => {
    if (!req.salesAccess.owner) return res.status(403).json({ error: 'Доступами управляет владелец' });
    await handler(req, res);
  });
  app.get(path + '/access', ownerOnly(async (_req, res) => {
    const { rows } = await pool.query('SELECT telegram_id FROM sales_admin_access ORDER BY telegram_id');
    res.json({ telegramIds: rows.map(row => row.telegram_id) });
  }));
  app.put(path + '/access/:telegramId', ownerOnly(async (req, res) => {
    const { telegramId } = req.params;
    if (!validId(telegramId) || telegramId === ownerId()) {
      return res.status(400).json({ error: 'Введите Telegram ID другого администратора' });
    }
    const actor = await findActor(telegramId);
    if (!actor?.is_admin) return res.status(400).json({ error: 'У этого пользователя нет роли администратора' });
    await pool.query('INSERT INTO sales_admin_access VALUES ($1) ON CONFLICT DO NOTHING', [telegramId]);
    audit(req.salesAccess.actor, 'sales.access_granted', 'user', actor.id);
    res.json({ ok: true });
  }));
  app.delete(path + '/access/:telegramId', ownerOnly(async (req, res) => {
    const { telegramId } = req.params;
    if (!validId(telegramId)) return res.status(400).json({ error: 'Введите Telegram ID администратора' });
    await transaction(async client => {
      await client.query('DELETE FROM sales_admin_access WHERE telegram_id = $1', [telegramId]);
      await client.query('DELETE FROM sales_web_sessions WHERE telegram_id = $1', [telegramId]);
      await client.query('DELETE FROM sales_login_codes WHERE telegram_id = $1', [telegramId]);
    });
    audit(req.salesAccess.actor, 'sales.access_revoked', 'telegram', telegramId);
    res.json({ ok: true });
  }));
}

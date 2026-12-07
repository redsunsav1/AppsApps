import { randomUUID } from 'node:crypto';
import { buildAvitoFeed } from './salesFeed.js';
import { cutoverAllowed, reviewCutover } from './salesCutover.js';

const fail = (status, msg) => { throw { status, msg }; };
const text = (value, max) => {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail(400, 'Проверьте текстовые поля');
  return value.trim();
};
const number = (value, label, min, max, precision = 0) => {
  const raw = String(value ?? '').trim().replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) fail(400, `Проверьте поле «${label}»`);
  const parsed = Number(raw);
  if (parsed < min || parsed > max || (precision === 0 && !Number.isInteger(parsed))) {
    fail(400, `Проверьте поле «${label}»`);
  }
  return parsed;
};
const httpsUrl = value => {
  const url = text(value, 2000);
  if (url && !/^https:\/\/[^\s<>]+$/i.test(url)) fail(400, 'Ссылка должна начинаться с https://');
  return url;
};
const statuses = ['FREE', 'BOOKED', 'SOLD'];

function readUnit(input) {
  const unit = {
    number: text(input?.number, 64),
    building: text(input?.building, 100),
    section: text(input?.section, 100),
    floor: number(input?.floor, 'Этаж', 1, 200),
    rooms: number(input?.rooms, 'Комнаты', 0, 20),
    area: number(input?.area, 'Площадь', 0.01, 10000, 2),
    price: number(input?.price, 'Цена', 1, 1e10, 2),
    status: input?.status,
    plan_image_url: httpsUrl(input?.plan_image_url),
    avito_id: text(input?.avito_id, 100),
  };
  if (!unit.number || !statuses.includes(unit.status)) fail(400, 'Укажите номер и статус квартиры');
  if (unit.avito_id && !/^[a-zA-Z0-9_-]+$/.test(unit.avito_id)) fail(400, 'ID объявления — латиница, цифры, дефис или подчёркивание');
  return unit;
}

function readFeedSettings(input) {
  if (!Array.isArray(input?.buildings) || input.buildings.length > 100 || !Array.isArray(input.images) || input.images.length > 20) {
    fail(400, 'Проверьте список корпусов и фотографий');
  }
  const listingIds = input.listingIds || [];
  if (!Array.isArray(listingIds) || listingIds.length > 5000) fail(400, 'Список прежних ID слишком большой');
  const ids = listingIds.map(item => ({ unitId: text(item?.unitId, 200), adId: text(item?.adId, 100) }));
  if (ids.some(item => !item.unitId || !/^[a-zA-Z0-9_-]+$/.test(item.adId))) fail(400, 'Проверьте пары ID квартиры и объявления');
  if (new Set(ids.map(item => item.unitId)).size !== ids.length || new Set(ids.map(item => item.adId)).size !== ids.length) {
    fail(400, 'В списке прежних ID есть повторения');
  }
  const propertyRights = text(input.propertyRights, 80);
  if (!['', 'Застройщик', 'Собственник', 'Посредник'].includes(propertyRights)) fail(400, 'Укажите права на объект');
  const buildings = input.buildings.map(item => {
    const developmentId = text(item?.developmentId, 40);
    if (!/^\d+$/.test(developmentId)) fail(400, 'Укажите числовой ID корпуса в Авито');
    const address = text(item?.address, 350);
    if (!address) fail(400, 'Укажите адрес корпуса');
    return { name: text(item?.name, 100), developmentId, address, floors: number(item?.floors, 'Этажность', 1, 200) };
  });
  if (new Set(buildings.map(item => item.name)).size !== buildings.length) fail(400, 'Названия корпусов повторяются');
  return { propertyRights, buildings, listingIds: ids, images: input.images.map(httpsUrl).filter(Boolean), description: text(input.description, 5000) };
}

export async function initSalesOffice(db) {
  await db.query(`
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS local_inventory BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS avito_settings JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE projects ADD COLUMN IF NOT EXISTS avito_published BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE units ADD COLUMN IF NOT EXISTS building TEXT;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sales_amo_checked_at TIMESTAMPTZ;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sales_amo_release_pending BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE units ADD COLUMN IF NOT EXISTS avito_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_units_avito_id ON units (avito_id) WHERE avito_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS sales_amo_inbox (
      account TEXT NOT NULL, id BIGINT NOT NULL, name TEXT NOT NULL, pipeline_id BIGINT NOT NULL,
      status_id BIGINT NOT NULL, responsible_user_id BIGINT, created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL, source_name TEXT,
      PRIMARY KEY(account, id)
    );
    CREATE INDEX IF NOT EXISTS idx_sales_amo_inbox_created ON sales_amo_inbox(account, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS sales_catalog_cutovers (
      project_id TEXT PRIMARY KEY, actor_user_id INT NOT NULL,
      legacy_feed_url TEXT, fingerprint TEXT NOT NULL, inventory JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS sales_amo_state (
      key TEXT PRIMARY KEY, checked_at TIMESTAMPTZ, cursor_seconds BIGINT, last_error TEXT
    );
  `);
}

async function getProject(db, id, lock = false) {
  const result = await db.query(`
    SELECT id, name, image_url, is_archived, local_inventory, avito_settings, avito_published, xmin::text AS revision
    FROM projects WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}
  `, [id]);
  if (!result.rowCount) fail(404, 'ЖК не найден');
  return result.rows[0];
}

async function getUnits(db, id) {
  return (await db.query(`
    SELECT u.id, u.number, u.building, u.section, u.floor, u.rooms, u.area, u.price, u.status,
           u.plan_image_url, u.avito_id, u.xmin::text AS revision,
           b.id IS NOT NULL AS has_booking, b.id AS booking_id, b.stage AS booking_stage, b.amocrm_lead_id,
           b.buyer_name, b.buyer_phone, b.expires_at
    FROM units u
    LEFT JOIN LATERAL (
      SELECT id, stage, amocrm_lead_id, buyer_name, buyer_phone, expires_at FROM bookings WHERE unit_id = u.id AND COALESCE(stage, 'INIT') <> 'CANCELLED'
      ORDER BY id DESC LIMIT 1
    ) b ON TRUE
    WHERE u.project_id = $1
    ORDER BY u.building, u.section, u.floor DESC, u.number, u.id
  `, [id])).rows;
}

async function readCutover(db, project) {
  const units = await getUnits(db, project.id);
  const unlinked = await db.query(`
    SELECT b.id FROM bookings b LEFT JOIN units u ON u.id = b.unit_id AND u.project_id = b.project_id
    WHERE b.project_id = $1 AND u.id IS NULL
      AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
    ORDER BY b.id
  `, [project.id]);
  return reviewCutover(project, units, unlinked.rows.map(row => row.id));
}

async function lockedLocalProject(db, id) {
  const project = await getProject(db, id, true);
  if (project.is_archived || !project.local_inventory) fail(409, 'Изменения доступны в действующем ЖК со своим каталогом');
  return project;
}

async function lockUnits(db, projectId, changes) {
  const rows = (await db.query(`
    SELECT id, number, price, status, xmin::text AS revision FROM units
    WHERE project_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE
  `, [projectId, changes.map(item => item.id)])).rows;
  const revisions = new Map(changes.map(item => [item.id, item.revision]));
  if (rows.length !== changes.length || rows.some(row => row.revision !== revisions.get(row.id))) {
    fail(409, 'Данные изменились. Обновите шахматку и повторите действие');
  }
  return rows;
}

async function saveUnit(db, id, projectId, unit, creating) {
  const clashes = await db.query(`
    SELECT 1 FROM units WHERE project_id = $1 AND id != $2
      AND COALESCE(building, '') = $3 AND COALESCE(section, '') = $4 AND number = $5
  `, [projectId, id, unit.building, unit.section, unit.number]);
  if (clashes.rowCount) fail(409, `Квартира №${unit.number} уже есть в этом корпусе и секции`);
  const values = [id, projectId, unit.building || null, unit.section || null, unit.number, unit.floor,
    unit.rooms, unit.area, unit.price, unit.status, unit.plan_image_url || null, unit.avito_id || null];
  if (creating) {
    await db.query(`
      INSERT INTO units (id, project_id, building, section, number, floor, rooms, area, price, status, plan_image_url, avito_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    `, values);
  } else {
    await db.query(`
      UPDATE units SET building = $3, section = $4, number = $5, floor = $6, rooms = $7,
        area = $8, price = $9, status = $10, plan_image_url = $11, avito_id = $12, updated_at = NOW()
      WHERE id = $1 AND project_id = $2
    `, values);
  }
}

export function registerSalesOffice(app, { pool, transaction, authorize, audit, getAmoConfig, getAmoStatusName, syncAmo, createBookingLead, holdHours }) {
  const staff = (handler, admin = false) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const actor = await authorize(req);
      if (!actor || (admin && !actor.is_admin)) return res.status(403).json({ error: 'Доступ ограничен' });
      await handler(req, res, actor);
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.msg });
      if (error.code === '55P03') return res.status(409).json({ error: 'Каталог или брони сейчас обновляются. Повторите сверку' });
      if (error.code === '23505') return res.status(409).json({ error: 'Такой код ЖК или ID объявления уже используется' });
      console.error('Sales office:', error.message);
      res.status(500).json({ error: 'Ошибка кабинета продаж' });
    }
  };

  app.get('/api/sales/projects', staff(async (req, res, actor) => {
    const { rows } = await pool.query(`
      SELECT id, name, is_archived, local_inventory, avito_published,
        (SELECT count(*)::int FROM units WHERE project_id = projects.id) AS unit_count
      FROM projects ORDER BY is_archived, name
    `);
    res.json({ projects: rows, canConfigure: actor.is_admin });
  }));

  app.post('/api/sales/projects', staff(async (req, res, actor) => {
    const id = text(req.body.id, 60);
    const name = text(req.body.name, 150);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !name) fail(400, 'Укажите название и код ЖК латиницей');
    await pool.query('INSERT INTO projects (id, name, image_url, local_inventory) VALUES ($1, $2, $3, TRUE)',
      [id, name, httpsUrl(req.body.image_url) || null]);
    await audit(actor, 'sales.project_created', 'project', id, { name });
    res.status(201).json({ id });
  }, true));

  app.get('/api/sales/projects/:id', staff(async (req, res) => {
    const project = await getProject(pool, req.params.id);
    res.json({ project, units: await getUnits(pool, project.id), amoAccount: getAmoConfig().account });
  }));

  app.get('/api/sales/projects/:id/takeover', staff(async (req, res) => {
    const project = await getProject(pool, req.params.id);
    const { counts, blockers, fingerprint } = await readCutover(pool, project);
    res.json({
      counts, blockers, fingerprint,
      enabled: cutoverAllowed(project.id) && !project.local_inventory,
    });
  }, true));

  app.post('/api/sales/projects/:id/takeover', staff(async (req, res, actor) => {
    if (req.body.confirm !== true || !/^[a-f0-9]{64}$/.test(req.body.fingerprint || '')) {
      fail(400, 'Сначала выполните сверку каталога и подтвердите переход');
    }
    const id = req.params.id;
    if (!cutoverAllowed(id)) fail(409, 'Переключение этого ЖК выключено в настройках выпуска');
    await transaction(async db => {
      const project = await getProject(db, id, true);
      if (project.local_inventory) return;
      // Не ждём текущих записей, чтобы переключение не задерживало обычную работу.
      await db.query('LOCK TABLE bookings, units IN SHARE ROW EXCLUSIVE MODE NOWAIT');
      const review = await readCutover(db, project);
      if (review.fingerprint !== req.body.fingerprint) fail(409, 'Каталог или брони изменились после сверки. Выполните её заново');
      if (review.blockers.length) fail(409, review.blockers.join('. '));
      await db.query(`
        INSERT INTO sales_catalog_cutovers (project_id, actor_user_id, legacy_feed_url, fingerprint, inventory)
        SELECT id, $2, feed_url, $3, $4 FROM projects WHERE id = $1
      `, [id, actor.id, review.fingerprint, JSON.stringify(review.snapshot)]);
      await db.query(`UPDATE projects SET local_inventory = TRUE, feed_url = NULL,
        feed_etag = NULL, feed_last_modified = NULL, feed_hash = NULL WHERE id = $1`, [id]);
      await db.query(`
        INSERT INTO audit_log (actor_user_id, action, target_type, target_id, details)
        VALUES ($1, 'sales.inventory_takeover', 'project', $2, $3)
      `, [actor.id, id, JSON.stringify(review.counts)]);
    });
    res.json({ ok: true });
  }, true));

  app.post('/api/sales/projects/:id/units', staff(async (req, res, actor) => {
    const rows = req.body.units;
    if (!Array.isArray(rows) || !rows.length || rows.length > 2000) fail(400, 'Загрузите от 1 до 2000 квартир за раз');
    const units = rows.map((row, index) => {
      try { return readUnit(row); }
      catch (error) { fail(error.status || 400, `Квартира в строке ${index + 1}: ${error.msg}`); }
    });
    const projectId = req.params.id;
    await transaction(async db => {
      await lockedLocalProject(db, projectId);
      for (const unit of units) await saveUnit(db, randomUUID(), projectId, unit, true);
    });
    await audit(actor, 'sales.units_imported', 'project', projectId, { count: units.length });
    res.status(201).json({ count: units.length });
  }));

  app.patch('/api/sales/projects/:id/units/:unitId', staff(async (req, res, actor) => {
    const id = req.params.unitId;
    const projectId = req.params.id;
    const unit = readUnit(req.body);
    const before = await transaction(async db => {
      await lockedLocalProject(db, projectId);
      const [current] = await lockUnits(db, projectId, [{ id, revision: req.body.revision }]);
      if (current.status !== unit.status) {
        const active = await db.query("SELECT 1 FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') <> 'CANCELLED'", [id]);
        if (active.rowCount) fail(409, 'Есть активная бронь или подтверждённая сделка. Измените её через карточку брони');
      }
      await saveUnit(db, id, projectId, unit, false);
      return current;
    });
    await audit(actor, 'sales.unit_updated', 'unit', id, { projectId, before, price: unit.price, status: unit.status });
    res.json({ ok: true });
  }));

  app.post('/api/sales/projects/:id/units/:unitId/book', staff(async (req, res, actor) => {
    const buyerName = text(req.body.buyerName, 200);
    const buyerPhone = text(req.body.buyerPhone, 40);
    if (!buyerName || !/^[+() 0-9-]+$/.test(buyerPhone) || buyerPhone.replace(/\D/g, '').length < 10) {
      fail(400, 'Укажите имя и телефон покупателя');
    }
    const id = req.params.unitId;
    const projectId = req.params.id;
    const booking = await transaction(async db => {
      await lockedLocalProject(db, projectId);
      const [unit] = await lockUnits(db, projectId, [{ id, revision: req.body.revision }]);
      if (unit.status !== 'FREE') fail(409, 'Квартира уже занята');
      const active = await db.query("SELECT 1 FROM bookings WHERE unit_id = $1 AND COALESCE(stage, 'INIT') <> 'CANCELLED'", [id]);
      if (active.rowCount) fail(409, 'На квартиру уже есть активная бронь');
      const { rows } = await db.query(`
        INSERT INTO bookings (user_id, unit_id, project_id, user_phone, user_name, user_company, stage, expires_at, buyer_name, buyer_phone)
        VALUES ($1, $2, $3, $4, $5, $6, 'INIT', NOW() + ($7::int * INTERVAL '1 hour'), $8, $9)
        RETURNING id, expires_at
      `, [actor.id, id, projectId, actor.phone, actor.first_name, actor.company, holdHours, buyerName, buyerPhone]);
      await db.query("UPDATE units SET status = 'BOOKED', updated_at = NOW() WHERE id = $1", [id]);
      return rows[0];
    });
    await audit(actor, 'sales.booking_created', 'booking', booking.id, { unit_id: id, project_id: projectId });
    createBookingLead(booking.id, { name: buyerName, phone: buyerPhone }).catch(error => console.error('Sales booking lead:', error.message));
    res.status(201).json(booking);
  }));

  app.patch('/api/sales/projects/:id/prices', staff(async (req, res, actor) => {
    const input = req.body.units;
    if (!Array.isArray(input) || !input.length || input.length > 2000) fail(400, 'Выберите от 1 до 2000 квартир');
    const changes = input.map(item => ({
      id: text(item?.id, 200), revision: text(item?.revision, 40), price: number(item?.price, 'Цена', 1, 1e10, 2),
    }));
    const prices = new Map(changes.map(item => [item.id, item.price]));
    if (prices.size !== changes.length) fail(400, 'Квартиры в списке повторяются');
    await transaction(async db => {
      await lockedLocalProject(db, req.params.id);
      const current = await lockUnits(db, req.params.id, changes);
      if (current.some(row => row.status !== 'FREE')) fail(409, 'Массовое изменение доступно для свободных квартир');
      await db.query(`
        UPDATE units SET price = patch.price, updated_at = NOW()
        FROM unnest($1::text[], $2::numeric[]) AS patch(id, price) WHERE units.id = patch.id
      `, [[...prices.keys()], [...prices.values()]]);
      await db.query(`
        INSERT INTO audit_log (actor_user_id, action, target_type, target_id, details)
        VALUES ($1, 'sales.prices_updated', 'project', $2, $3)
      `, [actor.id, req.params.id, JSON.stringify({ changes: current.map(row => ({ id: row.id, before: row.price, after: prices.get(row.id) })) })]);
    });
    res.json({ count: changes.length });
  }));

  app.put('/api/sales/projects/:id/feed', staff(async (req, res, actor) => {
    const settings = readFeedSettings(req.body.settings);
    const publish = req.body.publish === true;
    const result = await transaction(async db => {
      const project = await getProject(db, req.params.id, true);
      if (project.is_archived || publish && !project.local_inventory) fail(409, 'Публикация доступна для действующего ЖК со своим каталогом');
      if (req.body.revision !== project.revision) fail(409, 'Настройки изменились. Обновите кабинет');
      const units = await getUnits(db, project.id);
      const unitIds = new Set(units.map(unit => unit.id));
      if (settings.listingIds.some(item => !unitIds.has(item.unitId))) fail(400, 'В списке ID есть квартиры вне текущего каталога');
      const feed = buildAvitoFeed({ ...project, avito_settings: settings }, units);
      if (publish && feed.errors.length) fail(422, feed.errors.slice(0, 5).join('. '));
      if (publish && !project.avito_published && feed.count === 0) fail(422, 'Добавьте хотя бы одну квартиру для публикации');
      await db.query('UPDATE projects SET avito_settings = $2, avito_published = $3 WHERE id = $1',
        [project.id, JSON.stringify(settings), publish]);
      return { errors: feed.errors, count: feed.count };
    });
    await audit(actor, 'sales.feed_saved', 'project', req.params.id, { publish, count: result.count });
    res.json(result);
  }, true));

  app.get('/api/sales/projects/:id/feed', staff(async (req, res) => {
    const project = await getProject(pool, req.params.id);
    const feed = buildAvitoFeed(project, await getUnits(pool, project.id));
    res.json({ ...feed, published: project.avito_published });
  }));

  app.get('/feeds/avito/:id.xml', async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store');
      const feed = await transaction(async db => {
        const project = await getProject(db, req.params.id, true);
        if (!project.local_inventory || !project.avito_published || project.is_archived) fail(404, 'Фид отключён');
        return buildAvitoFeed(project, await getUnits(db, project.id));
      });
      if (feed.errors.length) return res.status(503).type('text/plain').send('Фид требует исправления данных');
      res.type('application/xml').send(feed.xml);
    } catch (error) {
      res.status(error.status || 503).type('text/plain').send(error.msg || 'Фид временно недоступен');
    }
  });

  app.get('/api/sales/inbox', staff(async (req, res) => {
    const config = getAmoConfig();
    const search = text(req.query.q, 150);
    const offset = Math.min(10000, Math.max(0, parseInt(req.query.offset, 10) || 0));
    const results = await Promise.all([
      pool.query(`
        SELECT br.id, br.status, br.buyer_name, br.buyer_phone, br.created_at, br.booking_id,
               u.number AS unit_number, p.name AS project_name
        FROM booking_requests br
        LEFT JOIN units u ON u.id = br.unit_id LEFT JOIN projects p ON p.id = br.project_id
        WHERE $1 = '' OR strpos(lower(concat_ws(' ', br.buyer_name, br.buyer_phone, p.name, u.number)), lower($1)) > 0
        ORDER BY br.created_at DESC, br.id DESC LIMIT 51 OFFSET $2
      `, [search, offset]),
      pool.query(`
        SELECT id, name, status_id, source_name, created_at, updated_at FROM sales_amo_inbox
        WHERE account = $1 AND pipeline_id = $2 AND ($3 = '' OR strpos(lower(concat_ws(' ', name, id, source_name)), lower($3)) > 0)
        ORDER BY created_at DESC, id DESC LIMIT 51 OFFSET $4
      `, [config.account || '', config.pipelineId || null, search, offset]),
      pool.query('SELECT checked_at, last_error FROM sales_amo_state WHERE key = $1', [config.inboxKey]),
      pool.query('SELECT checked_at, last_error FROM sales_amo_state WHERE key = $1', [config.bookingKey]),
    ]);
    res.json({
      requests: results[0].rows.slice(0, 50), leads: results[1].rows.slice(0, 50).map(row => ({ ...row, status_name: getAmoStatusName(row.status_id) })),
      hasMore: results.slice(0, 2).some(result => result.rowCount > 50),
      amoAccount: config.account, amoConfigured: Boolean(config.token && config.account),
      inboxConfigured: Boolean(config.token && config.account && config.pipelineId), inboxSync: results[2].rows[0],
      bookingSync: results[3].rows[0], releaseConfigured: Boolean(config.token && config.account && config.pipelineId && config.releaseIds.length),
    });
  }));

  app.post('/api/sales/amo/sync', staff(async (req, res) => {
    if (!getAmoConfig().token) fail(409, 'Подключение amoCRM не настроено');
    res.json(await syncAmo());
  }));
}

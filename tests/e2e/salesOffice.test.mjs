import { BASE, db, q, post, get, check, finish, sign } from './helpers.mjs';
import { salesAmoConfig, syncSalesAmo } from '../../server/salesAmo.js';

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';

const digest = value => createHash('sha256').update(value).digest('hex');
const admin = 1001;
const partner = 1002;
const staff = 1003;
const delegate = 1004;
await q('UPDATE users SET can_manage_bookings = TRUE WHERE telegram_id = $1', [staff]);
await q('UPDATE users SET is_admin = TRUE WHERE telegram_id = $1', [delegate]);

async function sales(path, cookie = '', body, method = 'GET', extra = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json(), cookie: response.headers.get('set-cookie') };
}

const auth = '/api/sales/auth';
const endpoint = '/api/sales/projects';
const access = '/api/sales/access';
const path = `${endpoint}/sales-e2e`;
if (existsSync(new URL('../../dist/sales-office.html', import.meta.url))) {
  const page = await fetch(BASE + '/sales-office');
  check('Веб-кабинет отдаётся отдельной страницей и запрещает встраивание', page.ok &&
    page.headers.get('content-security-policy') === "frame-ancestors 'none'" &&
    (await page.text()).includes('<title>Кабинет продаж</title>'));
}
for (const id of [partner, staff, admin, delegate]) {
  check('Данные мини-приложения не дают доступ к сайту (' + id + ')', (await get(endpoint, id)).status === 401);
}

async function challenge(id) {
  const result = await sales(auth + '/start', '', { telegramId: String(id) }, 'POST');
  const cookie = result.cookie?.split(';')[0] || '';
  const browserToken = cookie.split('=')[1] || '';
  return { result, cookie, browserToken };
}

async function signIn(id) {
  const login = await challenge(id);
  // Подменяем только одноразовый код в изолированной БД. Реальное сообщение Telegram не используем.
  const code = '754321';
  const changed = await q(`
    UPDATE sales_login_codes SET code_hash = $1
    WHERE browser_hash = $2 AND telegram_id = $3 RETURNING telegram_id
  `, [digest(login.browserToken + code), digest(login.browserToken), String(id)]);
  check('Код создаётся для разрешённого аккаунта ' + id, changed.length === 1);
  check('Код нельзя использовать из другого браузера', (await sales(auth + '/verify', '', { code }, 'POST')).status === 400);
  check('Неверный код отклоняется', (await sales(auth + '/verify', login.cookie, { code: '654321' }, 'POST')).status === 401);
  const result = await sales(auth + '/verify', login.cookie, { code }, 'POST');
  check('Вход создаёт защищённую сессию', result.status === 200 && result.cookie?.includes('HttpOnly') &&
    result.cookie.includes('SameSite=Strict') && result.cookie.includes('Path=/api/sales'), result.status);
  check('Успешно использованный код нельзя повторить', (await sales(auth + '/verify', login.cookie, { code }, 'POST')).status === 401);
  return { ...result, cookie: result.cookie?.match(/kp_sales_session=[a-f0-9]+/)?.[0] || '' };
}

for (const id of [partner, staff, delegate]) {
  const denied = await challenge(id);
  check('Для пользователя без разрешения код не создаётся (' + id + ')', denied.result.status === 200 &&
    !(await q('SELECT 1 FROM sales_login_codes WHERE browser_hash = $1', [digest(denied.browserToken)])).length);
}

const owner = await signIn(admin);
check('Владелец получает управление доступами', owner.data.owner === true);
const readSales = at => sales(at, owner.cookie);
const writeSales = (at, body, method = 'POST') => sales(at, owner.cookie, body, method);
check('Менеджеру без роли администратора нельзя выдать доступ', (await writeSales(access + '/' + staff, undefined, 'PUT')).status === 400);
check('Посторонний сайт не может выдать доступ', (await sales(access + '/' + delegate, owner.cookie, undefined, 'PUT',
  { 'Sec-Fetch-Site': 'same-site' })).status === 403);
check('Владелец выдаёт доступ администратору', (await writeSales(access + '/' + delegate, undefined, 'PUT')).status === 200);
const delegated = await signIn(delegate);
check('Администратор с разрешением видит кабинет и не может выдавать доступ другим',
  delegated.data.owner === false && (await sales(endpoint, delegated.cookie)).status === 200 &&
  (await sales(access, delegated.cookie)).status === 403);
await q('UPDATE users SET is_admin = FALSE WHERE telegram_id = $1', [delegate]);
check('Снятие роли администратора прекращает доступ', (await sales(endpoint, delegated.cookie)).status === 401);
await q('UPDATE users SET is_admin = TRUE WHERE telegram_id = $1', [delegate]);
check('Отзыв доступа аннулирует выданную сессию',
  (await writeSales(access + '/' + delegate, undefined, 'DELETE')).status === 200 &&
  (await sales(endpoint, delegated.cookie)).status === 401);
check('Владелец создаёт собственный ЖК', (await writeSales(endpoint, { id: 'sales-e2e', name: 'Тестовый ЖК' })).status === 201);
const fixture = { number: '27', building: 'A', section: '1', floor: '3', rooms: '2', area: '53.2', price: '6000000',
  status: 'FREE', plan_image_url: 'https://example.test/plan.jpg', avito_id: 'existing-27' };

const partial = await writeSales(`${path}/units`, { units: [fixture, { ...fixture, number: '28', price: '' }] });
check('Ошибка CSV не записывает первую строку', partial.status === 400 && (await readSales(path)).data?.units?.length === 0);
const create = await writeSales(`${path}/units`, { units: [fixture, { ...fixture, number: '28', avito_id: '' }] });
check('Владелец загружает квартиры', create.status === 201 && create.data?.count === 2, create);
let { project, units } = (await readSales(path)).data;
let unit = units.find(row => row.number === '27');

const batch = { units: [{ id: unit.id, revision: unit.revision, price: '6100000' }] };
const price = await writeSales(`${path}/prices`, batch, 'PATCH');
check('Массовая правка записывает цену и аудит', price.status === 200 &&
  Number((await q('SELECT price FROM units WHERE id = $1', [unit.id]))[0]?.price) === 6100000 &&
  (await q("SELECT 1 FROM audit_log WHERE action = 'sales.prices_updated' AND target_id = 'sales-e2e'")).length === 1, price);
check('Устаревшая версия цены отклоняется', (await writeSales(`${path}/prices`, batch, 'PATCH')).status === 409);

unit = (await readSales(path)).data.units.find(row => row.number === '27');
const book = () => writeSales(`${path}/units/${unit.id}/book`, staff,
  { revision: unit.revision, buyerName: 'Покупатель', buyerPhone: '+79990001122' });
const results = await Promise.all([book(), book()]);
check('Из двух одновременных запросов создаётся одна бронь', results.map(item => item.status).sort().join() === '201,409', results);
const bookingId = results.find(item => item.status === 201)?.data?.id;
check('Клуб видит ту же бронь', (await get('/api/units/sales-e2e', partner)).data.find(row => row.id === unit.id)?.status === 'BOOKED');

const settings = { description: 'Квартира & парк', propertyRights: 'Застройщик', images: [],
  buildings: [{ name: 'A', developmentId: '12345', address: 'Астрахань, корпус А', floors: 10 }] };
const configure = await writeSales(`${path}/feed`, { settings, publish: true, revision: project.revision }, 'PUT');
check('Фид публикует только свободную квартиру', configure.status === 200 && configure.data?.count === 1, configure);
const publicUrl = BASE + '/feeds/avito/sales-e2e.xml';
check('В публичном XML нет забронированной квартиры', !(await (await fetch(publicUrl)).text()).includes('existing-27'));

await q("UPDATE bookings SET amocrm_lead_id = '55001' WHERE id = $1", [bookingId]);
const config = salesAmoConfig({ AMOCRM_SUBDOMAIN: 'sandbox-sales', AMOCRM_TOKEN: 'mock-token',
  SALES_AMO_PIPELINE_ID: '12', SALES_AMO_RELEASE_STATUS_IDS: '612' });
const pool = { connect: async () => ({ query: db.query.bind(db), release() {} }) };
const synced = await syncSalesAmo(pool, config, async url => {
  if (new URL(url).pathname.endsWith('/55001')) {
    return Response.json({ id: 55001, pipeline_id: 12, status_id: 612 });
  }
  return Response.json({ _embedded: { leads: [{ id: 55001, pipeline_id: 12, status_id: 612, name: 'Запрос на квартиру', updated_at: Math.floor(Date.now() / 1000) }] } });
});
check('Снятие в amoCRM закрывает бронь и освобождает лот', synced.bookingsChanged === 1 &&
  (await q('SELECT stage FROM bookings WHERE id = $1', [bookingId]))[0]?.stage === 'CANCELLED' &&
  (await get('/api/units/sales-e2e', partner)).data.find(row => row.id === unit.id)?.status === 'FREE', synced);
check('Фид возвращает объявление под прежним ID', (await (await fetch(publicUrl)).text()).includes('<Id>existing-27</Id>'));
check('Фид не раскрывает телефон покупателя', !(await (await fetch(publicUrl)).text()).includes('79990001122'));

unit = (await readSales(path)).data.units.find(row => row.number === '27');
const manualBooking = await book();
check('Веб-сессия позволяет владельцу снять бронь вручную', manualBooking.status === 201 &&
  (await writeSales('/api/sales/bookings/cancel', { unitId: unit.id, expectedBookingId: manualBooking.data.id })).status === 200 &&
  (await readSales(path)).data.units.find(row => row.id === unit.id)?.status === 'FREE');

await q("INSERT INTO projects (id, name, feed_url) VALUES ('sales-legacy', 'Тестовый внешний ЖК', 'https://example.test/old.xml')");
await q("INSERT INTO units (id, project_id, number, status) VALUES ('legacy-flat', 'sales-legacy', '1', 'BOOKED')");
const legacyBefore = (await readSales(`${endpoint}/sales-legacy`)).data.project;
const draft = await writeSales(`${endpoint}/sales-legacy/feed`, {
  settings: { ...settings, listingIds: [{ unitId: 'legacy-flat', adId: 'legacy-ad' }] },
  publish: false, revision: legacyBefore.revision,
}, 'PUT');
check('Черновик нового фида можно подготовить до отключения старого', draft.status === 200 &&
  (await q("SELECT feed_url FROM projects WHERE id = 'sales-legacy'"))[0]?.feed_url === 'https://example.test/old.xml', draft);
const oldReview = (await readSales(`${endpoint}/sales-legacy/takeover`)).data;
check('Сверка показывает ручной резерв', oldReview.enabled && oldReview.counts.manualHolds === 1, oldReview);
await q("UPDATE units SET price = 6200000 WHERE id = 'legacy-flat'");
const stale = await writeSales(`${endpoint}/sales-legacy/takeover`, { confirm: true, fingerprint: oldReview.fingerprint });
check('После правки квартиры прежняя сверка не разрешает переключение', stale.status === 409, stale);
const freshReview = (await readSales(`${endpoint}/sales-legacy/takeover`)).data;
check('Миграция действующего ЖК сохраняет прежний ID и статус',
  (await writeSales(`${endpoint}/sales-legacy/takeover`, { confirm: true, fingerprint: freshReview.fingerprint })).status === 200 &&
  (await readSales(`${endpoint}/sales-legacy`)).data?.units?.[0]?.id === 'legacy-flat' &&
  (await q("SELECT status FROM units WHERE id = 'legacy-flat'"))[0]?.status === 'BOOKED');
check('Внешний импорт не может перезаписать переведённый ЖК',
  (await post('/api/sync-xml-url', admin, { projectId: 'sales-legacy', url: 'https://example.test/old.xml' })).status === 409 &&
  (await q("SELECT feed_url FROM projects WHERE id = 'sales-legacy'"))[0]?.feed_url === null);

check('Выход аннулирует сессию',
  (await writeSales(auth + '/logout')).status === 200 && (await readSales(endpoint)).status === 401);
await finish();

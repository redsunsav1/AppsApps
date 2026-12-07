import { BASE, db, q, post, get, check, finish, sign } from './helpers.mjs';
import { salesAmoConfig, syncSalesAmo } from '../../server/salesAmo.js';

async function writeSales(path, telegramId, body, method = 'POST') {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-init-data': sign(telegramId) },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

const admin = 1001;
const partner = 1002;
const staff = 1003;
await q('UPDATE users SET can_manage_bookings = TRUE WHERE telegram_id = $1', [staff]);

const endpoint = '/api/sales/projects';
const path = `${endpoint}/sales-e2e`;
const denied = await get(endpoint, partner);
check('Партнёр не видит кабинет', denied.status === 403);
check('Менеджер видит кабинет', (await get(endpoint, staff)).status === 200);
check('Менеджер не создаёт ЖК', (await writeSales(endpoint, staff, { id: 'sales-e2e', name: 'Тестовый ЖК' })).status === 403);
check('Администратор создаёт собственный ЖК', (await writeSales(endpoint, admin, { id: 'sales-e2e', name: 'Тестовый ЖК' })).status === 201);
const fixture = { number: '27', building: 'A', section: '1', floor: '3', rooms: '2', area: '53.2', price: '6000000',
  status: 'FREE', plan_image_url: 'https://example.test/plan.jpg', avito_id: 'existing-27' };

const partial = await writeSales(`${path}/units`, staff, { units: [fixture, { ...fixture, number: '28', price: '' }] });
check('Ошибка CSV не записывает первую строку', partial.status === 400 && (await get(path, staff)).data?.units?.length === 0);
const create = await writeSales(`${path}/units`, staff, { units: [fixture, { ...fixture, number: '28', avito_id: '' }] });
check('Менеджер загружает квартиры', create.status === 201 && create.data?.count === 2, create);
let { project, units } = (await get(path, staff)).data;
let unit = units.find(row => row.number === '27');

const batch = { units: [{ id: unit.id, revision: unit.revision, price: '6100000' }] };
const price = await writeSales(`${path}/prices`, staff, batch, 'PATCH');
check('Массовая правка записывает цену и аудит', price.status === 200 &&
  Number((await q('SELECT price FROM units WHERE id = $1', [unit.id]))[0]?.price) === 6100000 &&
  (await q("SELECT 1 FROM audit_log WHERE action = 'sales.prices_updated' AND target_id = 'sales-e2e'")).length === 1, price);
check('Устаревшая версия цены отклоняется', (await writeSales(`${path}/prices`, staff, batch, 'PATCH')).status === 409);

unit = (await get(path, staff)).data.units.find(row => row.number === '27');
const book = () => writeSales(`${path}/units/${unit.id}/book`, staff,
  { revision: unit.revision, buyerName: 'Покупатель', buyerPhone: '+79990001122' });
const results = await Promise.all([book(), book()]);
check('Из двух одновременных запросов создаётся одна бронь', results.map(item => item.status).sort().join() === '201,409', results);
const bookingId = results.find(item => item.status === 201)?.data?.id;
check('Клуб видит ту же бронь', (await get('/api/units/sales-e2e', partner)).data.find(row => row.id === unit.id)?.status === 'BOOKED');

const settings = { description: 'Квартира & парк', propertyRights: 'Застройщик', images: [],
  buildings: [{ name: 'A', developmentId: '12345', address: 'Астрахань, корпус А', floors: 10 }] };
const configure = await writeSales(`${path}/feed`, admin, { settings, publish: true, revision: project.revision }, 'PUT');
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

await q("INSERT INTO projects (id, name, feed_url) VALUES ('sales-legacy', 'Тестовый внешний ЖК', 'https://example.test/old.xml')");
await q("INSERT INTO units (id, project_id, number, status) VALUES ('legacy-flat', 'sales-legacy', '1', 'BOOKED')");
const legacyBefore = (await get(`${endpoint}/sales-legacy`, staff)).data.project;
const draft = await writeSales(`${endpoint}/sales-legacy/feed`, admin, {
  settings: { ...settings, listingIds: [{ unitId: 'legacy-flat', adId: 'legacy-ad' }] },
  publish: false, revision: legacyBefore.revision,
}, 'PUT');
check('Черновик нового фида можно подготовить до отключения старого', draft.status === 200 &&
  (await q("SELECT feed_url FROM projects WHERE id = 'sales-legacy'"))[0]?.feed_url === 'https://example.test/old.xml', draft);
const oldReview = (await get(`${endpoint}/sales-legacy/takeover`, admin)).data;
check('Сверка показывает ручной резерв', oldReview.enabled && oldReview.counts.manualHolds === 1, oldReview);
await q("UPDATE units SET price = 6200000 WHERE id = 'legacy-flat'");
const stale = await writeSales(`${endpoint}/sales-legacy/takeover`, admin, { confirm: true, fingerprint: oldReview.fingerprint });
check('После правки квартиры прежняя сверка не разрешает переключение', stale.status === 409, stale);
const freshReview = (await get(`${endpoint}/sales-legacy/takeover`, admin)).data;
check('Миграция действующего ЖК сохраняет прежний ID и статус',
  (await writeSales(`${endpoint}/sales-legacy/takeover`, admin, { confirm: true, fingerprint: freshReview.fingerprint })).status === 200 &&
  (await get(`${endpoint}/sales-legacy`, staff)).data?.units?.[0]?.id === 'legacy-flat' &&
  (await q("SELECT status FROM units WHERE id = 'legacy-flat'"))[0]?.status === 'BOOKED');
check('Внешний импорт не может перезаписать переведённый ЖК',
  (await post('/api/sync-xml-url', admin, { projectId: 'sales-legacy', url: 'https://example.test/old.xml' })).status === 409 &&
  (await q("SELECT feed_url FROM projects WHERE id = 'sales-legacy'"))[0]?.feed_url === null);

await finish();

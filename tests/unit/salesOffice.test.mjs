import assert from 'node:assert/strict';
import { cutoverAllowed, reviewCutover } from '../../server/salesCutover.js';
import { parseStringPromise } from 'xml2js';
import { buildAvitoFeed } from '../../server/salesFeed.js';
import { applyAmoBookingStatus, salesAmoConfig, syncSalesAmo } from '../../server/salesAmo.js';

const project = {
  avito_settings: {
    description: 'ЖК «Хорошо» & парк <у реки>',
    propertyRights: 'Застройщик',
    buildings: [{ name: '1', address: 'Астрахань, корпус 1', developmentId: '160', floors: 17 }],
    images: ['https://example.test/photo.webp?a=1&b=2'],
  },
};
const free = { id: 'a', number: '32', building: '1', floor: 7, rooms: 0, area: '31.2', price: '5400000', avito_id: 'previous-id', status: 'FREE' };
const listings = [free, { ...free, id: 'b', status: 'BOOKED' }, { ...free, id: 'c', status: 'SOLD' }, { ...free, id: 'd', has_booking: true }];
const feed = buildAvitoFeed(project, listings);
assert.deepEqual(feed.errors, []);
assert.equal(feed.count, 1);
const { Ads } = await parseStringPromise(feed.xml);
assert.equal(Ads.Ad.length, 1);
assert.equal(Ads.Ad[0].Id[0], 'previous-id');
assert.equal(Ads.Ad[0].Rooms[0], 'Студия');
assert.equal(Ads.Ad[0].Description[0], project.avito_settings.description);
assert.equal(Ads.Ad[0].Images[0].Image[0].$.url, project.avito_settings.images[0]);
assert.match(buildAvitoFeed(project, [...listings, { ...free, id: 'other' }]).errors[0], /повторяется ID/);
assert.match(buildAvitoFeed(project, [{ ...free, building: '2' }]).errors[0], /соответствие корпуса/);
assert.match(buildAvitoFeed(project, [{ ...free, price: null }]).errors[0], /цену/);
const automaticA = buildAvitoFeed(project, [{ ...free, avito_id: null }]);
const automaticB = buildAvitoFeed(project, [{ ...free, avito_id: null, price: 5100000 }]);
const migrated = buildAvitoFeed({ avito_settings: {
  ...project.avito_settings, listingIds: [{ unitId: free.id, adId: 'legacy-ad' }],
} }, [{ ...free, avito_id: null }]);
assert.match(migrated.xml, /<Id>legacy-ad<\/Id>/);
assert.equal(automaticA.xml.match(/<Id>(.*)<\/Id>/)[1], automaticB.xml.match(/<Id>(.*)<\/Id>/)[1]);
console.log('✅ Авито: XML, безопасное экранирование, постоянные ID, реальные остатки и проверка данных');

const config = salesAmoConfig({
  AMOCRM_SUBDOMAIN: 'Test-Account', AMOCRM_TOKEN: 'example', SALES_AMO_PIPELINE_ID: '12',
  SALES_AMO_RELEASE_STATUS_IDS: '143, 8854, 143, 142, bad',
});
assert.deepEqual(config.releaseIds, [143, 8854]);
const booking = { id: 71, amocrm_lead_id: '20000' };
const calls = [];
const db = { query: async (query, args) => {
  calls.push({ query, args });
  return { rowCount: 1, rows: [{ unit_id: 'u1' }] };
} };
assert.equal(await applyAmoBookingStatus(db, booking, undefined, config), false);
assert.equal(await applyAmoBookingStatus(db, booking, { id: 20000, pipeline_id: 99, status_id: 143 }, config), false);
assert.equal(await applyAmoBookingStatus(db, booking, { id: 20000, pipeline_id: 12, status_id: 15 }, config), false);
assert.equal(calls.length, 0);
assert.equal(await applyAmoBookingStatus(db, booking, { id: 20000, pipeline_id: 12, status_id: 8854 }, config), true);
assert.match(calls[1].query, /released_in_amocrm/);
assert.match(calls[2].query, /NOT EXISTS/);
assert.deepEqual(calls[2].args, ['u1', 'FREE']);
assert.equal(calls.at(-1).query, 'COMMIT');
calls.length = 0;
assert.equal(await applyAmoBookingStatus(db, booking, { id: 20000, pipeline_id: 12, status_id: 142 }, config), true);
assert.deepEqual(calls[2].args, ['u1', 'SOLD']);
assert.match(calls[1].query, /expires_at = NULL/);

const auditCalls = [];
const mock = {
  query: async (query, args) => {
    auditCalls.push({ query, args });
    if (query.includes(' AS acquired')) return { rows: [{ acquired: true }] };
    if (query.includes('SELECT b.id')) return { rows: [] };
    return { rows: [] };
  },
  release() {},
};
const read = await syncSalesAmo({ connect: async () => mock }, config, async url => {
  const params = new URL(url).searchParams;
  assert.equal(params.get('order[updated_at]'), 'desc');
  const page = params.get('page');
  return Response.json({ _embedded: { leads: [{ id: Number(page), pipeline_id: 12, status_id: 10, updated_at: Math.floor(Date.now() / 1000) }] },
    ...(page === '1' ? { _links: { next: { href: 'ignored' } } } : {}) });
});
assert.equal(read.leadsRead, 2);
assert.deepEqual(read.errors, []);
assert.equal(auditCalls.filter(call => call.query.includes('INSERT INTO sales_amo_inbox')).length, 2);
assert.match(auditCalls.at(-1).query, /advisory_unlock/);

const failure = await syncSalesAmo({ connect: async () => mock }, config, async () => new Response(null, { status: 429 }));
assert.deepEqual(failure.errors, ['amoCRM HTTP 429']);
assert.equal(auditCalls.findLast(call => call.query.includes('INSERT INTO sales_amo_state')).args[1], null);
console.log('✅ amoCRM: настройка этапов, снятие и продажа, страницы входящих, обработка ошибки');

const migrationProject = { id: 'hrz', avito_settings: project.avito_settings };
const own = reviewCutover(migrationProject, [free, { ...free, id: 'hold', status: 'BOOKED' }]);
assert.equal(own.counts.manualHolds, 1);
assert.deepEqual(own.blockers, []);
assert.equal(cutoverAllowed('hrz', ''), false);
assert.equal(cutoverAllowed('hrz', 'mnh, hrz'), true);
assert.notEqual(own.fingerprint, reviewCutover(migrationProject, [{ ...free, price: '9999999' }, { ...free, id: 'hold', status: 'BOOKED' }]).fingerprint);
assert.notEqual(own.fingerprint, reviewCutover(migrationProject, [free, { ...free, id: 'hold', status: 'BOOKED', booking_id: 17 }]).fingerprint);
assert.equal(reviewCutover(migrationProject, [{ ...free, booking_id: 17 }], [16]).blockers.length, 2);
console.log('✅ Переход: разрешённые ЖК, устаревшая сверка, ручной резерв и конфликт бронирования');

import { createHash } from 'node:crypto';

const escapeXml = value => String(value ?? '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const tag = (name, value) => `<${name}>${escapeXml(value)}</${name}>`;
const validImage = value => /^https:\/\/[^\s<>]+$/i.test(value || '');

export function buildAvitoFeed(project, units) {
  const settings = project.avito_settings || {};
  const errors = [];
  if (!settings.description || !settings.propertyRights) errors.push('Заполните описание и права на объект');
  const ads = [];
  const migratedIds = new Map((settings.listingIds || []).map(item => [item.unitId, item.adId]));
  const ids = new Set();
  for (const unit of units) {
    if (unit.status !== 'FREE' || unit.has_booking) continue;
    const building = settings.buildings?.find(item => item.name === (unit.building || unit.section || ''));
    const label = [unit.building, unit.section, `кв. ${unit.number}`].filter(Boolean).join(' / ');
    if (!building?.developmentId || !building.address || !building.floors) {
      errors.push(`${label} — заполните соответствие корпуса в настройках фида`);
      continue;
    }
    const images = [...new Set([unit.plan_image_url, ...(settings.images || [])].filter(validImage))];
    if (!images.length || !unit.number || !(Number(unit.price) > 0) || !(Number(unit.area) > 0)
        || !Number.isInteger(unit.rooms) || unit.rooms < 0 || !(unit.floor > 0 && unit.floor <= building.floors)) {
      errors.push(`${label} — проверьте номер, цену, площадь, комнаты, этаж и фото`);
      continue;
    }
    const listingId = unit.avito_id || migratedIds.get(unit.id) || `horosho-${createHash('sha256').update(unit.id).digest('hex').slice(0, 24)}`;
    if (ids.has(listingId)) {
      errors.push(`${label} — повторяется ID объявления ${listingId}`);
      continue;
    }
    ids.add(listingId);
    const fields = {
      Id: listingId, Category: 'Квартиры', OperationType: 'Продам',
      MarketType: 'Новостройка', PropertyRights: settings.propertyRights,
      NewDevelopmentId: building.developmentId, Address: building.address,
      Square: unit.area, Floor: unit.floor, Floors: building.floors,
      Rooms: unit.rooms === 0 ? 'Студия' : unit.rooms,
      Price: unit.price, Status: 'Квартира', Description: settings.description,
    };
    ads.push(`  <Ad>\n    ${Object.entries(fields).map(([key, value]) => tag(key, value)).join('\n    ')}\n    <Images>${images.map(url => `<Image url="${escapeXml(url)}" />`).join('')}</Images>\n  </Ad>`);
  }
  return { errors, count: ads.length, xml: `<?xml version="1.0" encoding="UTF-8"?>\n<Ads target="Avito.ru" formatVersion="3">\n${ads.join('\n')}\n</Ads>\n` };
}

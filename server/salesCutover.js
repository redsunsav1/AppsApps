import { createHash } from 'node:crypto';

export function cutoverAllowed(projectId, configured = process.env.SALES_CUTOVER_PROJECT_IDS || '') {
  return configured.split(',').map(value => value.trim()).includes(projectId);
}

export function reviewCutover(project, units, detachedBookings = []) {
  const snapshot = units.map(unit => ({
    id: unit.id, building: unit.building, section: unit.section, floor: unit.floor, number: unit.number,
    rooms: unit.rooms, area: unit.area, price: unit.price, status: unit.status, plan: unit.plan_image_url,
    avitoId: unit.avito_id, bookingId: unit.booking_id, leadId: unit.amocrm_lead_id, stage: unit.booking_stage,
  })).sort((a, b) => a.id.localeCompare(b.id));
  const counts = { total: snapshot.length, free: 0, booked: 0, sold: 0, manualHolds: 0, activeBookings: 0 };
  const invalid = [];
  const conflicts = [];
  for (const unit of snapshot) {
    if (unit.status === 'FREE') counts.free++;
    if (unit.status === 'BOOKED') counts.booked++;
    if (unit.status === 'SOLD') counts.sold++;
    if (unit.status === 'BOOKED' && !unit.bookingId) counts.manualHolds++;
    if (unit.bookingId && unit.stage !== 'COMPLETE') counts.activeBookings++;
    if (!['FREE', 'BOOKED', 'SOLD'].includes(unit.status) ||
        (unit.status === 'FREE' && (!unit.number || !(Number(unit.price) > 0) || !(Number(unit.area) > 0)))) {
      invalid.push(unit.number || unit.id);
    }
    if (unit.status === 'FREE' && unit.bookingId) conflicts.push(unit.number || unit.id);
  }
  const blockers = [];
  if (project.is_archived) blockers.push('ЖК в архиве');
  if (!counts.total) blockers.push('Каталог пуст');
  if (invalid.length) blockers.push(`Проверьте данные квартир: ${invalid.slice(0, 8).join(', ')}`);
  if (conflicts.length) blockers.push(`В свободных квартирах есть брони: ${conflicts.slice(0, 8).join(', ')}`);
  if (detachedBookings.length) blockers.push(`Брони без квартиры в каталоге: ${detachedBookings.slice(0, 8).join(', ')}`);
  const fingerprint = createHash('sha256').update(JSON.stringify([project.id, project.avito_settings, snapshot, detachedBookings])).digest('hex');
  return { counts, blockers, fingerprint, snapshot };
}

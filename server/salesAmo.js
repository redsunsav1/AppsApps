const positiveId = raw => /^\d+$/.test(raw || '') && Number.isSafeInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : null;

export function salesAmoConfig(env = process.env) {
  const account = /^[a-z0-9-]+$/i.test(env.AMOCRM_SUBDOMAIN || '') ? env.AMOCRM_SUBDOMAIN.toLowerCase() : '';
  const pipelineId = positiveId(env.SALES_AMO_PIPELINE_ID);
  const releaseIds = [...new Set((env.SALES_AMO_RELEASE_STATUS_IDS || '').split(',')
    .map(value => positiveId(value.trim())).filter(id => id && id !== 142))];
  return {
    account, pipelineId, releaseIds, token: env.AMOCRM_TOKEN,
    closeReleased: env.AMOCRM_CLOSE_RELEASED_LEADS !== 'false',
    inboxKey: `inbox:${account}:${pipelineId || 0}`,
    bookingKey: `bookings:${account}:${pipelineId || 0}`,
  };
}

async function amoGet(config, path, fetcher) {
  const response = await fetcher(`https://${config.account}.amocrm.ru/api/v4/${path}`, {
    headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/hal+json' },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (response.status === 204 || response.status === 404 && /^leads\/\d+$/.test(path)) return null;
  if (!response.ok) throw new Error(`amoCRM HTTP ${response.status}`);
  return response.json();
}

async function setState(db, key, cursor, error = null) {
  await db.query(`
    INSERT INTO sales_amo_state (key, checked_at, cursor_seconds, last_error)
    VALUES ($1, CASE WHEN $3::text IS NULL THEN NOW() ELSE NULL END, $2, $3)
    ON CONFLICT (key) DO UPDATE SET checked_at = COALESCE(EXCLUDED.checked_at, sales_amo_state.checked_at),
      cursor_seconds = COALESCE(EXCLUDED.cursor_seconds, sales_amo_state.cursor_seconds), last_error = EXCLUDED.last_error
  `, [key, cursor, error]);
}

async function pullInbox(db, config, fetcher) {
  const state = (await db.query('SELECT cursor_seconds FROM sales_amo_state WHERE key = $1', [config.inboxKey])).rows[0];
  const now = Math.floor(Date.now() / 1000);
  // Граница с отступом и повтор подтверждённых секунд учитывают задержку индекса amoCRM.
  const from = state?.cursor_seconds ? Number(state.cursor_seconds) - 300 : now - 30 * 86400;
  const to = now - 10;
  let count = 0;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({
      limit: '250', page: String(page), with: 'source',
      'order[updated_at]': 'desc',
    });
    const data = await amoGet(config, `leads?${params}`, fetcher);
    const leads = data?._embedded?.leads || [];
    if (data && !Array.isArray(data?._embedded?.leads)) throw new Error('Неожиданный ответ amoCRM');
    for (const lead of leads) {
      if (!(positiveId(String(lead.id)) && positiveId(String(lead.updated_at)))) throw new Error('Некорректная карточка amoCRM');
      if (lead.updated_at < from) continue;
      if (Number(lead.pipeline_id) !== config.pipelineId || lead.is_deleted) {
        await db.query('DELETE FROM sales_amo_inbox WHERE account = $1 AND id = $2 AND updated_at <= to_timestamp($3)', [config.account, lead.id, lead.updated_at]);
        continue;
      }
      await db.query(`
        INSERT INTO sales_amo_inbox (account, id, name, pipeline_id, status_id, responsible_user_id, created_at, updated_at, source_name)
        VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), to_timestamp($8), $9)
        ON CONFLICT (account, id) DO UPDATE SET name = EXCLUDED.name, pipeline_id = EXCLUDED.pipeline_id,
          status_id = EXCLUDED.status_id, responsible_user_id = EXCLUDED.responsible_user_id,
          updated_at = EXCLUDED.updated_at, source_name = EXCLUDED.source_name
        WHERE sales_amo_inbox.updated_at <= EXCLUDED.updated_at
      `, [config.account, lead.id, String(lead.name || 'Сделка').slice(0, 500), lead.pipeline_id, lead.status_id,
        lead.responsible_user_id || null, lead.created_at || lead.updated_at, lead.updated_at,
        lead._embedded?.source?.name || null]);
      count++;
    }
    if (!data?._links?.next || !leads.length || leads.some(lead => lead.updated_at < from)) break;
    if (page >= 100) throw new Error('amoCRM вернула слишком много страниц за один интервал');
  }
  await setState(db, config.inboxKey, to);
  return count;
}

export async function applyAmoBookingStatus(db, booking, lead, config) {
  const status = Number(lead?.status_id);
  const sold = status === 142;
  const release = config.releaseIds.includes(status);
  if (String(lead?.id) !== String(booking.amocrm_lead_id) || Number(lead.pipeline_id) !== config.pipelineId || (!sold && !release)) return false;
  await db.query('BEGIN');
  try {
    const changed = await db.query(`
      UPDATE bookings b SET ${sold ? 'expires_at = NULL' : "stage = 'CANCELLED', cancel_reason = 'released_in_amocrm', consent_token = NULL"}
      FROM projects p WHERE b.id = $1 AND b.amocrm_lead_id = $2 AND p.id = b.project_id AND p.local_inventory
        AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
        ${sold ? "AND EXISTS (SELECT 1 FROM units u WHERE u.id = b.unit_id AND (u.status IS DISTINCT FROM 'SOLD' OR b.expires_at IS NOT NULL))" : ''}
      RETURNING b.unit_id
    `, [booking.id, booking.amocrm_lead_id]);
    if (changed.rowCount) {
      await db.query(`
        UPDATE units u SET status = $2, updated_at = NOW()
        WHERE u.id = $1 ${sold ? '' : `AND u.status = 'BOOKED' AND NOT EXISTS (
          SELECT 1 FROM bookings b WHERE b.unit_id = u.id AND COALESCE(b.stage, 'INIT') <> 'CANCELLED'
        )`}
      `, [changed.rows[0].unit_id, sold ? 'SOLD' : 'FREE']);
      await db.query(`
        INSERT INTO audit_log (action, target_type, target_id, details)
        VALUES ($1, 'booking', $2, $3)
      `, [sold ? 'sales.amo_sold' : 'sales.amo_released', String(booking.id),
        JSON.stringify({ lead_id: booking.amocrm_lead_id, status_id: status })]);
    }
    await db.query('COMMIT');
    return changed.rowCount > 0;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function pushReleases(db, config, fetcher) {
  const { rows } = await db.query(`
    SELECT b.id, b.amocrm_lead_id FROM bookings b JOIN projects p ON p.id = b.project_id
    WHERE p.local_inventory AND b.sales_amo_release_pending AND b.amocrm_lead_id ~ '^[0-9]+$'
      AND b.stage = 'CANCELLED'
    ORDER BY b.sales_amo_checked_at NULLS FIRST, b.id LIMIT 12
  `);
  if (!config.closeReleased) return;
  let conflicts = 0;
  for (const booking of rows) {
    const path = `leads/${booking.amocrm_lead_id}`;
    const lead = await amoGet(config, path, fetcher);
    // Keep a won deal and surface the conflict. Never replace a won stage with a loss.
    if (lead && (Number(lead.status_id) === 142 || Number(lead.pipeline_id) !== config.pipelineId)) {
      conflicts++;
      await db.query('UPDATE bookings SET sales_amo_checked_at = NOW() WHERE id = $1', [booking.id]);
      continue;
    }
    if (lead && Number(lead.status_id) !== 143) {
      const response = await fetcher(`https://${config.account}.amocrm.ru/api/v4/${path}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(8000), body: JSON.stringify({ status_id: 143 }),
      });
      if (!response.ok) throw new Error(`amoCRM HTTP ${response.status}`);
    }
    await db.query("UPDATE bookings SET sales_amo_release_pending = FALSE WHERE id = $1 AND amocrm_lead_id = $2",
      [booking.id, booking.amocrm_lead_id]);
    if (rows.length > 1) await new Promise(resolve => setTimeout(resolve, 350));
  }
  // Sync status shows conflicts even when all incoming changes were processed.
  return conflicts;
}

async function checkBookings(db, config, fetcher) {
  const { rows } = await db.query(`
    SELECT b.id, b.amocrm_lead_id FROM bookings b JOIN projects p ON p.id = b.project_id
    WHERE p.local_inventory AND b.amocrm_lead_id ~ '^[0-9]+$'
      AND COALESCE(b.stage, 'INIT') NOT IN ('CANCELLED', 'COMPLETE')
      AND (b.sales_amo_checked_at IS NULL OR b.sales_amo_checked_at < NOW() - INTERVAL '1 minute')
    ORDER BY b.sales_amo_checked_at NULLS FIRST, b.id LIMIT 30
  `);
  let changes = 0;
  // Direct lead reads work without account-level API filtering.
  for (const booking of rows) {
    const lead = await amoGet(config, `leads/${booking.amocrm_lead_id}`, fetcher);
    if (await applyAmoBookingStatus(db, booking, lead, config)) changes++;
    await db.query('UPDATE bookings SET sales_amo_checked_at = NOW() WHERE id = $1', [booking.id]);
    if (rows.length > 1) await new Promise(resolve => setTimeout(resolve, 250));
  }
  const conflicts = await pushReleases(db, config, fetcher);
  await setState(db, config.bookingKey, null, conflicts ? `Проверьте закрытие в amoCRM по ${conflicts} броням` : null);
  return changes;
}

export async function syncSalesAmo(pool, config, fetcher = fetch) {
  if (!config.account || !config.token || !config.pipelineId) return { configured: false };
  const db = await pool.connect();
  try {
    const { rows: [lock] } = await db.query("SELECT pg_try_advisory_lock(hashtext('sales_amo_sync')) AS acquired");
    if (!lock.acquired) return { running: true };
    try {
      const result = { configured: true, errors: [] };
      // Even if the intake API fails, booking reconciliation is attempted.
      for (const [key, field, run] of [
        [config.bookingKey, 'bookingsChanged', checkBookings], [config.inboxKey, 'leadsRead', pullInbox],
      ]) {
        try { result[field] = await run(db, config, fetcher); }
        catch (error) {
          const message = /^amoCRM HTTP \d{3}$/.test(error.message) ? error.message : 'Не удалось завершить сверку';
          console.error('Sales amoCRM sync:', key, error.name || error.message);
          await setState(db, key, null, message);
          result.errors.push(message);
        }
      }
      return result;
    } finally {
      await db.query("SELECT pg_advisory_unlock(hashtext('sales_amo_sync'))");
    }
  } finally {
    db.release();
  }
}

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, Building2, Download, Grid3X3, Inbox, Link2, Plus, RefreshCw, Search, X } from 'lucide-react';
import { getAuthData, saveAdminPin } from '../utils/auth';
import { confirmDialog } from '../utils/dialog';
import { catalogColumns, parseCatalogCsv, type CatalogRow } from '../utils/salesCsv';
import './SalesOffice.css';

type Status = 'FREE' | 'BOOKED' | 'SOLD';
type Tab = 'catalog' | 'inbox' | 'feed';
type FeedSettings = {
  description: string;
  propertyRights: string;
  images: string[];
  listingIds: { unitId: string; adId: string }[];
  buildings: { name: string; developmentId: string; address: string; floors: number }[];
};
type Project = {
  id: string; name: string; revision: string; is_archived: boolean; local_inventory: boolean;
  avito_published: boolean; unit_count: number; avito_settings: Partial<FeedSettings>;
};
type Unit = {
  id: string; number: string; building: string | null; section: string | null; floor: number;
  rooms: number; area: string; price: string; status: Status; plan_image_url: string | null;
  avito_id: string | null; revision: string; has_booking: boolean; booking_id?: number; booking_stage?: string;
  buyer_name?: string; buyer_phone?: string; expires_at?: string; amocrm_lead_id?: string;
};
type Preview = { count: number; errors: string[]; xml: string };
type SyncState = { checked_at?: string; last_error?: string };
type Intake = {
  requests: { id: number; status: string; buyer_name: string; buyer_phone: string; created_at: string; booking_id: number | null; unit_number: string; project_name: string }[];
  leads: { id: string; name: string; status_id: string; status_name?: string; source_name: string; created_at: string }[];
  amoAccount: string; inboxConfigured: boolean; releaseConfigured: boolean; inboxSync?: SyncState; bookingSync?: SyncState; hasMore: boolean;
};

const labels: Record<Status, string> = { FREE: 'Свободна', BOOKED: 'Бронь', SOLD: 'Продана' };
const requestLabels: Record<string, string> = {
  OPEN: 'Ожидает покупателя', BOOKED: 'В бронь', LOST: 'Квартира занята', CANCELLED: 'Отменена', EXPIRED: 'Истекла',
};
const money = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Samara' });
const emptyUnit: CatalogRow = {
  number: '', building: '', section: '', floor: '', rooms: '', area: '', price: '', status: 'FREE', plan_image_url: '', avito_id: '',
};
const unitFields = [
  ['number', 'Номер квартиры'], ['building', 'Корпус'], ['section', 'Секция'], ['floor', 'Этаж'],
  ['rooms', 'Комнаты (0 для студии)'], ['area', 'Площадь, м²'], ['price', 'Цена, ₽'],
  ['plan_image_url', 'Ссылка на планировку'], ['avito_id', 'ID объявления Авито'],
] as const;

class SalesError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method, headers: { 'x-init-data': getAuthData(), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new SalesError(result?.error || 'Не удалось выполнить запрос', response.status);
  return result;
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = Object.assign(document.createElement('a'), { href: url, download: name });
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Panel({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: 'nearest' }); }, []);
  return <section ref={panel} className="so-panel">
    <header><h2>{title}</h2><button className="so-icon" type="button" onClick={close} aria-label="Закрыть"><X size={19} /></button></header>
    {children}
  </section>;
}

function UnitEditor({ unit, amoAccount, editable, busy, save, reserve, release, close }: {
  unit?: Unit; amoAccount?: string; editable: boolean; busy: boolean; save: (data: CatalogRow) => void;
  reserve: (buyerName: string, buyerPhone: string) => void; release: () => void; close: () => void;
}) {
  const [values, setValues] = useState<CatalogRow>(() => unit
    ? Object.fromEntries(catalogColumns.map(key => [key, String(unit[key] ?? '')])) as CatalogRow
    : { ...emptyUnit });
  const [booking, setBooking] = useState(false);
  const [buyerName, setBuyerName] = useState('');
  const [buyerPhone, setBuyerPhone] = useState('');
  return <Panel title={unit ? `Квартира №${unit.number}` : 'Новая квартира'} close={close}>
    {unit?.has_booking && <div className="so-message">
      <strong>{unit.booking_stage === 'COMPLETE' ? 'Сделка подтверждена' : 'Активная бронь'}</strong>
      <div>{[unit.buyer_name, unit.buyer_phone, unit.expires_at && `до ${date.format(new Date(unit.expires_at))}`].filter(Boolean).join(' · ')}</div>
      {unit.amocrm_lead_id && (amoAccount ? <a
        href={`https://${amoAccount}.amocrm.ru/leads/detail/${unit.amocrm_lead_id}`} target="_blank" rel="noreferrer">Сделка amoCRM №{unit.amocrm_lead_id}</a>
        : <small>Сделка amoCRM №{unit.amocrm_lead_id}</small>)}
    </div>}
    {booking ? <form className="so-form" onSubmit={event => { event.preventDefault(); reserve(buyerName, buyerPhone); }}>
      <label>Имя покупателя<input required maxLength={200} value={buyerName} onChange={event => setBuyerName(event.target.value)} /></label>
      <label>Телефон<input required type="tel" maxLength={40} value={buyerPhone} onChange={event => setBuyerPhone(event.target.value)} /></label>
      <div className="so-actions"><button className="so-primary" disabled={busy}>Поставить бронь</button><button type="button" onClick={() => setBooking(false)}>Назад</button></div>
    </form> : <form className="so-form" onSubmit={event => { event.preventDefault(); save(values); }}>
      <div className="so-field-grid">
        {unitFields.map(([key, label]) => <label key={key}>{label}
          <input value={values[key]} disabled={!editable || busy} required={['number', 'floor', 'rooms', 'area', 'price'].includes(key)}
            inputMode={['floor', 'rooms', 'area', 'price'].includes(key) ? 'decimal' : undefined}
            onChange={event => setValues({ ...values, [key]: event.target.value })} />
        </label>)}
        <label>Статус<select disabled={!editable || busy || unit?.has_booking} value={values.status}
          onChange={event => setValues({ ...values, status: event.target.value })}>
          <option value="FREE">Свободна</option><option value="BOOKED">Ручной резерв</option><option value="SOLD">Продана</option>
        </select></label>
      </div>
      <div className="so-actions">
        {editable && <button disabled={busy} className="so-primary">Сохранить</button>}
        {editable && unit?.status === 'FREE' && !unit.has_booking &&
          <button disabled={busy} type="button" onClick={() => setBooking(true)}>Забронировать</button>}
        {editable && unit?.status === 'BOOKED' && unit.has_booking && unit.booking_stage !== 'COMPLETE' &&
          <button disabled={busy} type="button" onClick={release}>Снять бронь</button>}
      </div>
    </form>}
  </Panel>;
}

function FeedEditor({ project, units, canConfigure, busy, save, load, preview }: {
  project: Project; units: Unit[]; canConfigure: boolean; busy: boolean;
  save: (settings: FeedSettings, publish: boolean) => void; load: () => void; preview?: Preview;
}) {
  const settings = project.avito_settings;
  const [description, setDescription] = useState(settings.description || '');
  const [propertyRights, setPropertyRights] = useState(settings.propertyRights || '');
  const [images, setImages] = useState((settings.images || []).join('\n'));
  const [listingIds, setListingIds] = useState((settings.listingIds || []).map(item => `${item.unitId};${item.adId}`).join('\n'));
  const [buildings, setBuildings] = useState(() => {
    const names = [...new Set(units.map(unit => unit.building || unit.section || ''))];
    const existing = settings.buildings || [];
    return [...existing, ...names.filter(name => !existing.some(item => item.name === name)).map(name => ({
      name, developmentId: '', address: '', floors: 0,
    }))];
  });
  const editable = canConfigure && !project.is_archived;
  const collectSettings = (): FeedSettings => ({
    description, propertyRights, images: images.split('\n').map(item => item.trim()).filter(Boolean),
    buildings: buildings.filter(item => item.developmentId || item.address || item.floors),
    listingIds: listingIds.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
      const [unitId, adId, ...extra] = line.split(';').map(value => value.trim());
      return { unitId, adId: extra.length ? '' : adId || '' };
    }),
  });
  const feedPath = `/feeds/avito/${encodeURIComponent(project.id)}.xml`;
  return <section className="so-panel">
    <header><h2>Выгрузка в Авито</h2><span className="so-chip">{project.avito_published ? 'Опубликована' : 'Черновик'}</span></header>
    {project.avito_published && <div className="so-message"><a href={feedPath} target="_blank" rel="noreferrer">{window.location.origin + feedPath}</a></div>}
    <form className="so-form" onSubmit={event => { event.preventDefault(); save(collectSettings(), project.avito_published); }}>
      <label>Описание объявлений<textarea rows={3} value={description} disabled={!editable} maxLength={5000} onChange={event => setDescription(event.target.value)} /></label>
      <div className="so-field-grid">
        <label>Права на объект<select value={propertyRights} disabled={!editable} onChange={event => setPropertyRights(event.target.value)}>
          <option value="">Выберите</option><option>Застройщик</option><option>Собственник</option><option>Посредник</option>
        </select></label>
        <label>Фото проекта, по одной HTTPS-ссылке на строку<textarea rows={2} value={images} disabled={!editable} onChange={event => setImages(event.target.value)} /></label>
      </div>
      <label>Прежние ID Авито, по паре «ID квартиры;ID объявления» на строку
        <textarea rows={3} value={listingIds} disabled={!editable} onChange={event => setListingIds(event.target.value)} />
      </label>
      <button type="button" onClick={() => {
        const previous = new Map((settings.listingIds || []).map(item => [item.unitId, item.adId]));
        const csv = units.map(unit => [unit.id, unit.avito_id || previous.get(unit.id) || '', unit.number, unit.building || '', unit.section || '']
          .map(value => `"${String(value).replaceAll('"', '""')}"`).join(';')).join('\n');
        download(`${project.id}-avito-ids.csv`, `\uFEFFunit_id;avito_id;number;building;section\n${csv}`, 'text/csv;charset=utf-8');
      }}><Download size={16} /> Скачать ID квартир</button>
      {buildings.map((item, index) => <fieldset key={item.name} disabled={!editable || busy} className="so-field-grid">
        <legend>{item.name || 'Корпус без обозначения'}</legend>
        <label>ID корпуса в Авито<input inputMode="numeric" value={item.developmentId}
          onChange={event => setBuildings(buildings.map((row, i) => i === index ? { ...row, developmentId: event.target.value } : row))} /></label>
        <label>Адрес<input value={item.address} onChange={event => setBuildings(buildings.map((row, i) => i === index ? { ...row, address: event.target.value } : row))} /></label>
        <label>Этажность<input type="number" min="1" max="200" value={item.floors || ''}
          onChange={event => setBuildings(buildings.map((row, i) => i === index ? { ...row, floors: Number(event.target.value) } : row))} /></label>
      </fieldset>)}
      <div className="so-actions">
        {editable && <button disabled={busy} className="so-primary">{project.avito_published ? 'Сохранить изменения' : 'Сохранить черновик'}</button>}
        <button disabled={busy} type="button" onClick={load}>Проверить сохранённую выгрузку</button>
        {editable && project.local_inventory && <button disabled={busy} type="button" onClick={async () => {
          if (await confirmDialog(project.avito_published ? 'Отключить публичную ссылку фида?' : 'Открыть XML-фид по публичной ссылке?')) {
            save(collectSettings(), !project.avito_published);
          }
        }}>{project.avito_published ? 'Отключить фид' : 'Опубликовать'}</button>}
      </div>
    </form>
    {preview && <div className="so-message">
      <strong>Готово объявлений: {preview.count}</strong>
      <ul>{preview.errors.slice(0, 15).map((error, index) => <li key={index}>{error}</li>)}</ul>
      {preview.errors.length > 15 && <p>Других ошибок: {preview.errors.length - 15}</p>}
      <button type="button" disabled={Boolean(preview.errors.length)} onClick={() => download(`${project.id}-avito.xml`, preview.xml, 'application/xml')}><Download size={16} /> Скачать XML</button>
    </div>}
  </section>;
}

function IntakePanel({ data, busy, refresh, offset, page, search, setSearch }: {
  data?: Intake; busy: boolean; refresh: () => void; offset: number; page: (value: number) => void;
  search: string; setSearch: (value: string) => void;
}) {
  return <div className="so-stack">
    <div className="so-toolbar">
      <label className="so-search"><Search size={17} /><input aria-label="Поиск по заявкам" placeholder="Имя, телефон, ЖК или номер сделки" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <button disabled={busy} onClick={refresh}><RefreshCw size={16} /> Сверить с amoCRM</button>
    </div>
    {data && <>
      <div className="so-message">
        <p>{data.inboxConfigured ? 'Входящие amoCRM' : 'Входящие amoCRM · воронка не подключена'}
          {data.inboxSync?.checked_at && ` · ${date.format(new Date(data.inboxSync.checked_at))}`}
          {data.inboxSync?.last_error && ` · ${data.inboxSync.last_error}`}</p>
        <p>{data.releaseConfigured ? 'Статусы снятия брони настроены' : 'Статусы снятия брони не настроены'}
          {data.bookingSync?.last_error && ` · ${data.bookingSync.last_error}`}</p>
      </div>
      <section className="so-panel"><header><h2>Заявки из приложения</h2></header>
        <div className="so-list">{data.requests.length ? data.requests.map(row => <article key={row.id}>
          <div><strong>{row.buyer_name || `Заявка №${row.id}`}</strong><p>{[row.project_name, row.unit_number && `кв. ${row.unit_number}`, row.buyer_phone].filter(Boolean).join(' · ')}</p></div>
          <div><span>{row.booking_id ? `Бронь №${row.booking_id}` : requestLabels[row.status] || row.status}</span><small>{date.format(new Date(row.created_at))}</small></div>
        </article>) : <p>Заявок пока нет.</p>}</div>
      </section>
      <section className="so-panel"><header><h2>Сделки в amoCRM</h2></header>
        <div className="so-list">{data.leads.length ? data.leads.map(row => <article key={row.id}>
          <div><a href={`https://${data.amoAccount}.amocrm.ru/leads/detail/${row.id}`} target="_blank" rel="noreferrer"><strong>{row.name}</strong></a>
            <p>{row.source_name || `Сделка №${row.id}`}</p></div>
          <div><span>{row.status_name || (Number(row.status_id) === 142 ? 'Успешно' : Number(row.status_id) === 143 ? 'Закрыта' : 'В работе')}</span><small>{date.format(new Date(row.created_at))}</small></div>
        </article>) : <p>Сделок пока нет.</p>}</div>
      </section>
      {(offset > 0 || data.hasMore) && <div className="so-actions">
        <button disabled={offset === 0} onClick={() => page(offset - 50)}>Назад</button>
        <span>Страница {offset / 50 + 1}</span>
        <button disabled={!data.hasMore} onClick={() => page(offset + 50)}>Дальше</button>
      </div>}
    </>}
  </div>;
}

export function SalesOffice({ close, onCatalogChanged }: { close: () => void; onCatalogChanged: () => void }) {
  const [tab, setTab] = useState<Tab>('catalog');
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  const [detail, setDetail] = useState<{ project: Project; units: Unit[]; amoAccount?: string }>();
  const [canConfigure, setCanConfigure] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<string>();
  const [newProject, setNewProject] = useState(false);
  const [importRows, setImportRows] = useState<CatalogRow[]>();
  const [priceDelta, setPriceDelta] = useState('');
  const [priceMode, setPriceMode] = useState('percent');
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [intake, setIntake] = useState<Intake>();
  const [intakeSearch, setIntakeSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [listReload, setListReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [needPin, setNeedPin] = useState(false);
  const [pin, setPin] = useState('');

  const base = `/api/sales/projects/${encodeURIComponent(projectId)}`;
  const project = detail?.project.id === projectId ? detail.project : undefined;
  const units = project ? detail?.units || [] : [];
  const editable = Boolean(project?.local_inventory && !project.is_archived);
  const report = (failure: unknown) => {
    setError(failure instanceof Error ? failure.message : 'Не удалось выполнить запрос');
    if (failure instanceof SalesError && failure.status === 403) setNeedPin(true);
  };
  const refresh = () => { setReload(value => value + 1); setListReload(value => value + 1); setPreview(undefined); };
  const update = async (task: () => Promise<unknown>, message: string, changed = true) => {
    setBusy(true); setError(''); setNotice('');
    try {
      await task();
      if (message) setNotice(message);
      if (changed) { refresh(); onCatalogChanged(); }
    } catch (failure) { report(failure); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    let current = true;
    api<{ projects: Project[]; canConfigure: boolean }>('/api/sales/projects').then(result => {
      if (!current) return;
      setProjects(result.projects);
      setCanConfigure(result.canConfigure);
      setNeedPin(false);
      setProjectId(previous => previous || result.projects.find(item => !item.is_archived)?.id || result.projects[0]?.id || '');
    }).catch(failure => { if (current) report(failure); });
    return () => { current = false; };
  }, [listReload]);

  useEffect(() => {
    if (!projectId || tab === 'inbox') return;
    let current = true;
    api<{ project: Project; units: Unit[]; amoAccount?: string }>(base).then(result => {
      if (current) setDetail(result);
    }).catch(failure => { if (current) report(failure); });
    return () => { current = false; };
  }, [base, projectId, reload, tab]);

  useEffect(() => {
    if (tab !== 'inbox') return;
    let current = true;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: intakeSearch, offset: String(offset) });
      api<Intake>(`/api/sales/inbox?${params}`).then(result => {
        if (current) setIntake(result);
      }).catch(failure => { if (current) report(failure); });
    }, 180);
    return () => { clearTimeout(timer); current = false; };
  }, [tab, intakeSearch, offset, reload]);

  const grouped = useMemo(() => {
    const groups = new Map<string, Map<number, Unit[]>>();
    const query = filter.trim().toLowerCase();
    for (const unit of units) {
      if ((status && unit.status !== status) || (query && ![unit.number, unit.building, unit.section].join(' ').toLowerCase().includes(query))) continue;
      const name = [unit.building && `Корпус ${unit.building}`, unit.section && `Секция ${unit.section}`].filter(Boolean).join(' · ') || 'Без корпуса и секции';
      const floorMap = groups.get(name) || new Map<number, Unit[]>();
      const floorUnits = floorMap.get(unit.floor) || [];
      floorUnits.push(unit);
      floorMap.set(unit.floor, floorUnits);
      groups.set(name, floorMap);
    }
    return groups;
  }, [units, filter, status]);
  const visibleFree = [...grouped.values()].flatMap(map => [...map.values()].flat()).filter(unit => unit.status === 'FREE');
  const editUnit = units.find(unit => unit.id === editing);

  function switchProject(id: string) {
    setProjectId(id); setEditing(undefined); setSelected([]); setImportRows(undefined);
    setPreview(undefined); setFilter(''); setStatus(''); setError(''); setNotice('');
  }

  async function submitPrices(event: FormEvent) {
    event.preventDefault();
    const value = Number(priceDelta.trim().replace(',', '.'));
    if (!priceDelta.trim() || !Number.isFinite(value)) { setError('Укажите число для изменения цен'); return; }
    const changes = units.filter(unit => selected.includes(unit.id)).map(unit => ({
      id: unit.id, revision: unit.revision, price: Math.round(100 * (priceMode === 'percent'
        ? Number(unit.price) * (1 + value / 100) : priceMode === 'delta' ? Number(unit.price) + value : value)) / 100,
    }));
    if (!changes.length || changes.some(item => !(item.price > 0))) { setError('Цена должна быть больше нуля'); return; }
    const examples = changes.slice(0, 4).map(change => {
      const unit = units.find(item => item.id === change.id)!;
      return `№${unit.number} · ${money.format(Number(unit.price))} → ${money.format(change.price)} ₽`;
    });
    if (!await confirmDialog([`Изменить цены для ${changes.length} квартир?`, ...examples].join('\n'))) return;
    void update(async () => {
      await api(`${base}/prices`, 'PATCH', { units: changes });
      setSelected([]); setPriceDelta('');
    }, 'Цены обновлены');
  }

  return <main className="sales-office">
    <header className="so-top"><div className="so-top-inner">
      <button className="so-icon" onClick={close} aria-label="Вернуться в приложение"><ArrowLeft size={22} /></button>
      <h1>Кабинет продаж</h1>
      <button className="so-icon so-refresh" type="button" onClick={refresh} disabled={busy} aria-label="Обновить"><RefreshCw size={19} /></button>
    </div></header>
    <div className="so-body">
      {needPin ? <form className="so-panel so-form" onSubmit={event => {
        event.preventDefault();
        saveAdminPin(pin.trim()); setPin(''); setError(''); refresh();
      }}>
        <h2>Доступ отдела продаж</h2>
        <label>PIN<input required type="password" value={pin} onChange={event => setPin(event.target.value)} /></label>
        {error && <p role="alert" className="so-error">{error}</p>}
        <button className="so-primary">Войти</button>
      </form> : <>
        <nav className="so-nav" aria-label="Кабинет продаж">
          <button aria-pressed={tab === 'catalog'} onClick={() => setTab('catalog')}><Grid3X3 size={17} /> Шахматка</button>
          <button aria-pressed={tab === 'inbox'} onClick={() => setTab('inbox')}><Inbox size={17} /> Входящие</button>
          <button aria-pressed={tab === 'feed'} onClick={() => setTab('feed')}><Link2 size={17} /> Фид Авито</button>
        </nav>
        {error && <div role="alert" className="so-message so-error">{error}</div>}
        {notice && <div role="status" className="so-message">{notice}</div>}
        {tab === 'inbox' ? <IntakePanel data={intake} busy={busy} offset={offset} page={setOffset} search={intakeSearch}
          setSearch={value => { setIntakeSearch(value); setOffset(0); }}
          refresh={() => void update(async () => {
            const result = await api<{ configured?: boolean; running?: boolean; errors?: string[] }>('/api/sales/amo/sync', 'POST');
            setReload(value => value + 1);
            if (result.configured === false) throw new Error('Укажите воронку amoCRM для сверки');
            if (result.errors?.length) throw new Error(result.errors.join('. '));
          }, 'Запрос на сверку обработан', false)} /> : <>
          <div className="so-toolbar">
            <label><Building2 size={17} /><select aria-label="Жилой комплекс" value={projectId} onChange={event => switchProject(event.target.value)}>
              {!projects.length && <option value="">Выберите ЖК</option>}
              {projects.map(item => <option key={item.id} value={item.id}>{item.name}{item.is_archived ? ' · архив' : ''}</option>)}
            </select></label>
            {canConfigure && <button disabled={busy} onClick={() => setNewProject(true)}><Plus size={17} /> Новый ЖК</button>}
          </div>
          {newProject && <Panel title="Новый ЖК" close={() => setNewProject(false)}>
            <form className="so-form" onSubmit={event => {
              event.preventDefault();
              const values = Object.fromEntries(new FormData(event.currentTarget));
              void update(async () => {
                const result = await api<{ id: string }>('/api/sales/projects', 'POST', values);
                setNewProject(false); switchProject(result.id);
              }, 'ЖК добавлен');
            }}>
              <label>Название<input name="name" maxLength={150} required /></label>
              <label>Код латиницей<input name="id" pattern={'[a-z0-9][a-z0-9\\-]*'} maxLength={60} required /></label>
              <label>Обложка (HTTPS)<input name="image_url" type="url" /></label>
              <button className="so-primary" disabled={busy}>Создать ЖК</button>
            </form>
          </Panel>}
          {project && <>
            {tab === 'feed' ? <FeedEditor key={`${project.id}/${project.revision}`} project={project} units={units}
              canConfigure={canConfigure} busy={busy} preview={preview}
              load={() => void update(async () => setPreview(await api<Preview>(`${base}/feed`)), '', false)}
              save={(settings, publish) => void update(
                () => api(`${base}/feed`, 'PUT', { settings, publish, revision: project.revision }), 'Настройки фида сохранены')} />
            : <>
              {!project.local_inventory && <div className="so-message">ЖК использует внешний каталог.
                {canConfigure && !project.is_archived && units.length > 0 && <button disabled={busy} onClick={async () => {
                  void update(async () => {
                    const review = await api<{
                      fingerprint: string; enabled: boolean; blockers: string[];
                      counts: { total: number; free: number; booked: number; sold: number; manualHolds: number };
                    }>(`${base}/takeover`);
                    if (review.blockers.length) throw new Error(review.blockers.join('. '));
                    const summary = `Квартир: ${review.counts.total}. Свободно: ${review.counts.free}, в брони: ${review.counts.booked}, продано: ${review.counts.sold}. Ручных резервов: ${review.counts.manualHolds}.`;
                    if (!review.enabled) { setNotice(`${summary} Переключение ЖК ещё выключено.`); return; }
                    if (!await confirmDialog(`${summary}\n\nПереключить «${project.name}» на свой каталог и отключить входящий фид?`)) return;
                    await api(`${base}/takeover`, 'POST', { confirm: true, fingerprint: review.fingerprint });
                    refresh(); onCatalogChanged(); setNotice('Свой каталог включён');
                  }, '', false);
                }}>Сверить каталог перед переходом</button>}
              </div>}
              <div className="so-metrics">{(['FREE', 'BOOKED', 'SOLD'] as Status[]).map(key =>
                <button key={key} aria-pressed={status === key} onClick={() => setStatus(status === key ? '' : key)}>
                  <i data-status={key} />{labels[key]} <strong>{units.filter(unit => unit.status === key).length}</strong>
                </button>)}</div>
              <div className="so-toolbar">
                <label className="so-search"><Search size={17} /><input aria-label="Поиск квартиры" placeholder="Номер, корпус или секция" value={filter} onChange={event => setFilter(event.target.value)} /></label>
                {editable && <>
                  <button onClick={() => { setEditing('new'); setImportRows(undefined); }}><Plus size={17} /> Квартира</button>
                  <label className="so-upload">Импорт CSV<input aria-label="Импорт CSV" type="file" accept=".csv,text/csv" onChange={async event => {
                    const input = event.currentTarget;
                    const file = input.files?.[0];
                    input.value = '';
                    if (!file) return;
                    try {
                      if (file.size > 4 * 1024 * 1024) throw new Error('Размер CSV должен быть меньше 4 МБ');
                      const rows = parseCatalogCsv(await file.text());
                      if (!rows.length || rows.length > 2000) throw new Error('В файле должно быть от 1 до 2000 квартир');
                      setImportRows(rows); setEditing(undefined); setError('');
                    } catch (failure) { report(failure); }
                  }} /></label>
                </>}
              </div>
              {importRows && <Panel title={`В импорте ${importRows.length} квартир`} close={() => setImportRows(undefined)}>
                <div className="so-list">{importRows.slice(0, 5).map((row, index) => <article key={index}>
                  <strong>№{row.number}</strong><span>{row.floor} этаж · {row.area} м² · {row.price} ₽</span>
                </article>)}</div>
                <button disabled={busy} className="so-primary" onClick={() => void update(async () => {
                  await api(`${base}/units`, 'POST', { units: importRows });
                  setImportRows(undefined);
                }, 'Квартиры добавлены')}>Добавить квартиры</button>
              </Panel>}
              {editable && <button className="so-plain" onClick={() => download('sales_catalog_template.csv',
                `\uFEFF${catalogColumns.join(';')}\n;;;;;;;FREE;;\n`, 'text/csv;charset=utf-8')}><Download size={16} /> Шаблон CSV</button>}
              {editing && <UnitEditor key={editing} unit={editUnit} amoAccount={detail?.amoAccount} editable={editable} busy={busy}
                close={() => setEditing(undefined)}
                save={values => void update(async () => {
                  if (editUnit) await api(`${base}/units/${encodeURIComponent(editUnit.id)}`, 'PATCH', { ...values, revision: editUnit.revision });
                  else await api(`${base}/units`, 'POST', { units: [values] });
                  setEditing(undefined);
                }, 'Квартира сохранена')}
                reserve={(buyerName, buyerPhone) => editUnit && void update(async () => {
                  await api(`${base}/units/${encodeURIComponent(editUnit.id)}/book`, 'POST', { buyerName, buyerPhone, revision: editUnit.revision });
                  setEditing(undefined);
                }, 'Бронь создана')}
                release={async () => {
                  if (!editUnit || !await confirmDialog(`Снять бронь с квартиры №${editUnit.number}?`)) return;
                  void update(async () => {
                    await api('/api/bookings/cancel', 'POST', { initData: getAuthData(), unitId: editUnit.id, expectedBookingId: editUnit.booking_id });
                    setEditing(undefined);
                  }, 'Бронь снята');
                }} />}
              {editable && visibleFree.length > 0 && <div className="so-actions">
                <button type="button" onClick={() => setSelected([...new Set([...selected, ...visibleFree.map(unit => unit.id)])])}>Выбрать видимые свободные</button>
                {selected.length > 0 && <button type="button" onClick={() => setSelected([])}>Снять выбор</button>}
              </div>}
              {selected.length > 0 && <form className="so-toolbar so-pricebar" onSubmit={submitPrices}>
                <strong>Выбрано: {selected.length}</strong>
                <select aria-label="Режим цены" value={priceMode} onChange={event => setPriceMode(event.target.value)}>
                  <option value="percent">Изменить на %</option><option value="delta">Изменить на ₽</option><option value="fixed">Установить цену, ₽</option>
                </select>
                <input aria-label="Новое значение" required inputMode="decimal" value={priceDelta} onChange={event => setPriceDelta(event.target.value)} placeholder="Значение" />
                <button className="so-primary" disabled={busy}>Применить</button>
              </form>}
              {!grouped.size && <p className="so-message">{units.length ? 'По фильтру квартир нет.' : 'Добавьте квартиры вручную или импортируйте CSV.'}</p>}
              {[...grouped].map(([groupName, floors]) => <section className="so-panel so-board" key={groupName}>
                <header><h2>{groupName}</h2></header>
                {[...floors].sort(([a], [b]) => b - a).map(([floor, items]) => <div className="so-floor" key={floor}>
                  <small>{floor} эт.</small>
                  <div className="so-units">{items.sort((a, b) => a.number.localeCompare(b.number, 'ru', { numeric: true })).map(unit =>
                    <div className="so-unit" data-status={unit.status} key={unit.id}>
                      <button type="button" onClick={() => { setEditing(unit.id); setImportRows(undefined); }}>
                        <strong>№{unit.number}</strong><span>{unit.rooms ? `${unit.rooms} комн.` : 'Студия'} · {unit.area} м²</span>
                        <span>{money.format(Number(unit.price))} ₽</span><small>{labels[unit.status]}</small>
                      </button>
                      {editable && unit.status === 'FREE' && <input type="checkbox" checked={selected.includes(unit.id)}
                        aria-label={`Выбрать квартиру №${unit.number}`} onChange={event => setSelected(event.target.checked
                          ? [...selected, unit.id] : selected.filter(id => id !== unit.id))} />}
                    </div>)}</div>
                </div>)}
              </section>)}
            </>}
          </>}
        </>}
      </>}
    </div>
  </main>;
}

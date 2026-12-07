import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { SalesOffice } from './components/SalesOffice';
import { salesApi as api, SalesError } from './utils/salesApi';

type Session = { owner: boolean };
const desktop = window.matchMedia('(min-width: 1000px)');
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось выполнить запрос';

function SignIn({ onSignIn }: { onSignIn: (session: Session) => void }) {
  const [telegramId, setTelegramId] = useState('');
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [pinRequired, setPinRequired] = useState<boolean>();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (!sent) {
        const options = await api<{ pinRequired: boolean }>('/api/sales/auth/options');
        await api('/api/sales/auth/start', 'POST', { telegramId: telegramId.trim() });
        setPinRequired(options.pinRequired);
        setSent(true);
      } else {
        onSignIn(await api<Session>('/api/sales/auth/verify', 'POST', { code: code.trim() }, pin.trim()));
      }
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  return <main className="sales-office so-centered">
    <form className="so-panel so-form so-login" onSubmit={submit}>
      <h1>Кабинет продаж</h1>
      {sent ? <>
        <p>Если доступ выдан, код придёт в Telegram от бота «Клуб Партнёров». Код действует 10 минут.</p>
        <label>Код из Telegram<input autoFocus required inputMode="numeric" autoComplete="one-time-code"
          pattern="[0-9]{6}" maxLength={6} value={code} onChange={event => setCode(event.target.value)} /></label>
        {pinRequired && <label>PIN администратора<input required type="password" value={pin}
          onChange={event => setPin(event.target.value)} /></label>}
      </> : <label>Telegram ID<input autoFocus required inputMode="numeric"
        pattern="[1-9][0-9]{0,15}" value={telegramId} onChange={event => setTelegramId(event.target.value)} /></label>}
      {error && <p role="alert" className="so-error">{error}</p>}
      <div className="so-actions">
        <button className="so-primary" disabled={busy}>{sent ? 'Войти' : 'Получить код'}</button>
        {sent && <button type="button" disabled={busy} onClick={() => {
          setCode(''); setPin(''); setError(''); setSent(false);
        }}>Запросить заново</button>}
      </div>
    </form>
  </main>;
}

function Access({ back, onSessionExpired }: { back: () => void; onSessionExpired: () => void }) {
  const [ids, setIds] = useState<string[]>();
  const [telegramId, setTelegramId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = async () => setIds((await api<{ telegramIds: string[] }>('/api/sales/access')).telegramIds);
  function report(failure: unknown) {
    if (failure instanceof SalesError && failure.status === 401) onSessionExpired();
    else setError(message(failure));
  }
  useEffect(() => { void refresh().catch(report); }, []);

  async function change(id: string, method: 'PUT' | 'DELETE') {
    setBusy(true);
    setError('');
    try {
      await api('/api/sales/access/' + encodeURIComponent(id), method);
      await refresh();
      setTelegramId('');
    } catch (failure) {
      report(failure);
    } finally {
      setBusy(false);
    }
  }

  return <main className="sales-office">
    <header className="so-top"><div className="so-top-inner">
      <h1>Доступ к кабинету продаж</h1>
      <button type="button" onClick={back}>Назад в кабинет</button>
    </div></header>
    <div className="so-body">
      <form className="so-panel so-form" onSubmit={event => {
        event.preventDefault();
        void change(telegramId.trim(), 'PUT');
      }}>
        <label>Telegram ID администратора<input required inputMode="numeric" pattern="[1-9][0-9]{0,15}"
          value={telegramId} onChange={event => setTelegramId(event.target.value)} /></label>
        {error && <p role="alert" className="so-error">{error}</p>}
        <button className="so-primary so-plain" disabled={busy}>Выдать доступ</button>
      </form>
      {ids?.length ? <ul className="so-stack so-access-list">
        {ids.map(id => <li key={id} className="so-panel so-actions">
          <span>{id}</span><button type="button" disabled={busy} onClick={() => {
            if (window.confirm(`Отозвать доступ у администратора ${id}?`)) void change(id, 'DELETE');
          }}>Отозвать</button>
        </li>)}
      </ul> : ids && <p>Доступ есть только у владельца.</p>}
    </div>
  </main>;
}

function Website() {
  const [wide, setWide] = useState(desktop.matches);
  const [session, setSession] = useState<Session | null>();
  const [access, setAccess] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const resize = () => setWide(desktop.matches);
    desktop.addEventListener('change', resize);
    return () => desktop.removeEventListener('change', resize);
  }, []);
  useEffect(() => {
    if (!wide || session !== undefined) return;
    let current = true;
    api<Session>('/api/sales/auth/session').then(result => { if (current) setSession(result); })
      .catch(failure => {
        if (!current) return;
        if (failure instanceof SalesError && failure.status === 401) setSession(null);
        else setError(message(failure));
      });
    return () => { current = false; };
  }, [wide, session]);
  const reset = () => { setAccess(false); setSession(null); };
  const logout = async () => {
    try {
      await api('/api/sales/auth/logout', 'POST');
      reset();
    } catch (failure) {
      if (failure instanceof SalesError && failure.status === 401) reset();
      else window.alert(message(failure));
    }
  };
  if (!wide) return <main className="sales-office so-centered"><p>Откройте кабинет продаж на компьютере.</p></main>;
  if (session === undefined) return <main className="sales-office so-centered">
    {error ? <div role="alert">{error} <button type="button" onClick={() => window.location.reload()}>Повторить</button></div> : <p>Загрузка кабинета…</p>}
  </main>;
  if (!session) return <SignIn onSignIn={setSession} />;
  if (session.owner && access) return <Access back={() => setAccess(false)} onSessionExpired={reset} />;
  return <SalesOffice onLogout={logout} onSessionExpired={reset} onAccess={session.owner ? () => setAccess(true) : undefined} />;
}

createRoot(document.getElementById('root')!).render(<Website />);

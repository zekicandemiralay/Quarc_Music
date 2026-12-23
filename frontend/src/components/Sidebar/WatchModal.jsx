import { useEffect, useState } from 'react';
import { Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { startRemoteControl } from '../../lib/remoteControl';

// Pair a Garmin watch for remote control, and remove paired ones.
export default function WatchModal({ onClose }) {
  const { t, i18n } = useTranslation();
  const [code, setCode] = useState('');
  const [devices, setDevices] = useState([]);
  const [message, setMessage] = useState(null); // { ok, text }

  async function load() {
    try {
      const res = await fetch('/api/remote/devices');
      if (res.ok) setDevices(await res.json());
    } catch {}
  }

  useEffect(() => { load(); }, []);

  async function handleSubmit(e) {
    e.preventDefault();
    if (code.length !== 6) return;
    setMessage(null);
    try {
      const res = await fetch('/api/remote/pair/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (!res.ok) {
        const key = res.status === 404 ? 'watch.badCode' : res.status === 429 ? 'watch.tooMany' : 'watch.failed';
        setMessage({ ok: false, text: t(key) });
        return;
      }
      setCode('');
      setMessage({ ok: true, text: t('watch.paired') });
      await load();
      startRemoteControl(); // this player can be controlled right away
    } catch {
      setMessage({ ok: false, text: t('watch.failed') });
    }
  }

  async function remove(id) {
    await fetch(`/api/remote/devices/${id}`, { method: 'DELETE' }).catch(() => {});
    await load();
    startRemoteControl(); // disconnects if that was the last watch
  }

  // The database stores UTC without saying so.
  const date = (value) => new Date(`${value.replace(' ', 'T')}Z`).toLocaleDateString(i18n.language);

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
      <div className="bg-zinc-800 rounded-2xl p-6 w-full max-w-sm space-y-4">
        <div className="flex justify-between items-center">
          <h3 className="text-white font-semibold">{t('watch.title')}</h3>
          <button onClick={onClose} className="text-zinc-500 hover:text-white"><X size={18} /></button>
        </div>
        <p className="text-zinc-400 text-sm">{t('watch.hint')}</p>
        <form onSubmit={handleSubmit} className="space-y-3">
          <input
            inputMode="numeric"
            autoComplete="off"
            placeholder={t('watch.code')}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className="w-full bg-zinc-700 text-white rounded-lg px-4 py-2.5 text-center text-lg tracking-[0.3em] focus:outline-none focus:ring-2 focus:ring-white/20 placeholder:tracking-normal placeholder:text-sm placeholder-zinc-500"
          />
          {message && <p className={`text-xs ${message.ok ? 'text-green-400' : 'text-red-400'}`}>{message.text}</p>}
          <button
            type="submit"
            disabled={code.length !== 6}
            className="w-full bg-white text-black rounded-lg py-2.5 text-sm font-medium hover:bg-zinc-200 transition-colors disabled:opacity-40"
          >
            {t('watch.pair')}
          </button>
        </form>
        {devices.length > 0 && (
          <ul className="space-y-1 border-t border-zinc-700 pt-3">
            {devices.map((d) => (
              <li key={d.id} className="flex items-center gap-2 text-sm">
                <span className="text-white flex-1 truncate">{d.name}</span>
                <span className="text-zinc-500 text-xs">{t('watch.pairedOn', { date: date(d.createdAt) })}</span>
                <button onClick={() => remove(d.id)} className="text-zinc-500 hover:text-red-400" title={t('watch.remove')}>
                  <Trash2 size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

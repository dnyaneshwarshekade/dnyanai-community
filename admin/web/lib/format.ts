export const fmtTime = (t?: string | number) =>
  t ? new Date(t).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–';

export const ago = (t?: string | number) => {
  if (!t) return '–';
  const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

export const elapsed = (t: string | number) => {
  const s = Math.max(0, Math.round((Date.now() - new Date(t).getTime()) / 1000));
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return (hh ? `${hh}:${String(mm).padStart(2, '0')}` : `${mm}`) + `:${String(ss).padStart(2, '0')}`;
};

export const bytes = (n?: number | null) =>
  n == null ? '–' : n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(0) + ' MB' : (n / 1e3).toFixed(0) + ' KB';

export const num = (jid: string) => String(jid || '').split('@')[0].split(':')[0];

export const chatName = (jid: string, b?: any) =>
  b?.chatNames?.[jid] || (String(jid).endsWith('@g.us') ? 'Group ' + num(jid).slice(-6) : '+' + num(jid));

export const cx = (...a: any[]) => a.filter(Boolean).join(' ');

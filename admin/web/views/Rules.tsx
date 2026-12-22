'use client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { fromText, toText, type Format, type Rules as RuleSet } from '@/lib/rulesText';
import { useAdmin } from '@/components/admin';
import { Segmented } from '@/components/Segmented';
import { Btn, Empty, useUi } from '@/components/ui';

type Loaded = { rules: RuleSet; revision: string; help: Record<string, string>; projects: string[] };
type Change = { rule: string; before: unknown; after: unknown };

const MAX_FILE = 90_000;
const tail = (id: unknown) => { const n = String(id).split('@')[0]; return n.length > 4 ? '…' + n.slice(-4) : n; };
const people = (list?: unknown[]) => list?.length ? list.map(tail).join(', ') : 'nobody';
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const shown = (v: unknown) => v === null || v === undefined ? 'not set' : typeof v === 'string' ? v : JSON.stringify(v);
const routeName = (r: RuleSet) => r.nameMatch || 'Group ' + tail(r.jid);

/** What happens to a message, in order. The first item of each row is the rule to open in the editor. */
function steps(r: RuleSet): { key: string; title: string; lines: ReactNode[] }[] {
  const roles = r.allowedSenders.map((n: string) => `${tail(n)} is ${r.roles[n] || r.defaultRole}`);
  const words = r.triggerWords.map((w: string) => `“${w}”`).join(' or ');
  const s = r.scheduling, m = r.reminders;
  return [
    { key: 'blockedChats', title: 'Ignored chats', lines: [r.blockedChats.length ? `${count(r.blockedChats.length, 'chat')} always ignored: ${people(r.blockedChats)}` : 'None'] },
    { key: 'allowedSenders', title: 'Who may use it', lines: [roles.join(', '), `Allowed numbers without a role get ${r.defaultRole}.`] },
    { key: 'triggerWords', title: 'When it answers', lines: [
      `The message starts with ${words}, or replies to one of its messages.`,
      r.dmNoTrigger && r.dmNoTriggerSenders.length ? `No trigger word needed in a direct chat from ${people(r.dmNoTriggerSenders)}.` : 'Direct chats need the trigger word too.',
      r.transcribe.enabled ? 'Voice notes are turned into text first.' : 'Voice notes are ignored.',
    ] },
    { key: 'chatRoutes', title: 'Group rules', lines: r.chatRoutes.length ? r.chatRoutes.map((x: RuleSet) =>
      [routeName(x), x.project && 'project ' + x.project, x.role && 'role ' + x.role, x.senders && 'for ' + people(x.senders), x.noTrigger && 'no trigger word', x.planFirst && 'plan first'].filter(Boolean).join(' · ')) : ['None'] },
    { key: 'planFirstForDev', title: 'What happens to the task', lines: [
      'admin runs it. ask can only read.',
      r.planFirstForDev ? `dev gets a plan first and replies go within ${r.planExpiryMinutes} min.` : 'dev runs it without a plan.',
      r.defaultProject ? `Project is ${r.defaultProject} unless the message or group names one.` : 'No default project.',
    ] },
    { key: 'maxConcurrent', title: 'While it runs', lines: [
      `Up to ${count(r.maxConcurrent, 'task')} at once, ${r.maxWatchHours} h each.`,
      r.maxProgressMessages ? `Progress every ${r.progressMinutes} min, at most ${r.maxProgressMessages} times.` : 'No progress messages.',
    ] },
    { key: 'scheduling', title: 'Schedules and monitors', lines: [
      `${s.maxPerChat} per chat, ${count(s.maxMonitorsPerChat, 'monitor')}, ${s.maxPerReply} booked per reply.`,
      `Repeats every ${s.minIntervalMinutes} min or slower. A monitor lasts up to ${count(s.maxMonitorDays, 'day')} or ${s.maxChecksPerMonitor} checks.`,
      `Paused after ${count(s.pauseAfterFailures, 'failure')}. Times are in ${r.timeZone}.`,
    ] },
    { key: 'reminders', title: 'Reminders', lines: [m.enabled
      ? `${m.afterHours.length ? `After ${m.afterHours.join(' h, ')} h, ` : ''}${m.everyHours ? `then every ${m.everyHours} h, ` : ''}for up to ${count(m.maxDays, 'day')}.` : 'Off'] },
  ];
}

const FIXED = [
  'Monitors only read. They never change anything.',
  'Credentials cannot be put in a schedule.',
  'A scheduled run cannot book more schedules.',
  'ask can only set personal reminders.',
];

export default function Rules({ setDirty }: { setDirty: (dirty: boolean) => void }) {
  const { go } = useAdmin();
  const { confirm, toast } = useUi();
  const [data, setData] = useState<Loaded>();
  const [format, setFormat] = useState<Format>('yaml');
  const [text, setText] = useState('');
  const [original, setOriginal] = useState('');
  const [error, setError] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  const load = useCallback(async (as: Format) => {
    try {
      const next = await api<Loaded>('/api/studio/rules');
      const t = toText(next.rules, as, next.help);
      setData(next); setText(t); setOriginal(t); setError('');
    } catch (e) { setError((e as Error).message); }
  }, []);
  useEffect(() => { void load('yaml'); }, [load]);

  const edited = text !== original;
  useEffect(() => { setDirty(edited); return () => setDirty(false); }, [edited, setDirty]);

  const problem = useMemo(() => {
    if (!text) return '';
    try { fromText(text, format); return ''; } catch (e) { return (e as Error).message; }
  }, [text, format]);

  // A hand-edited config.json can hold a value of the wrong type. The editor must still open so it can be fixed.
  const flow = useMemo(() => { try { return data ? steps(data.rules) : []; } catch { return null; } }, [data]);

  if (!data) return error ? <p role="alert">{error}</p> : <Empty>Loading rules…</Empty>;

  const change = (value: string) => { setText(value); setError(''); };
  const switchTo = (next: Format) => {
    if (next === format) return;
    if (problem) return toast('Fix the mistake first: ' + problem, 'bad');
    setText(edited ? toText(fromText(text, format), next, data.help) : toText(data.rules, next, data.help));
    setOriginal(toText(data.rules, next, data.help));
    setFormat(next);
  };
  const reload = async () => {
    if (edited && !(await confirm('Reload the rules?', 'Your unsaved edits will be lost.', 'Reload', true))) return;
    await load(format);
  };
  const open = (key: string) => {
    const at = text.search(new RegExp(format === 'yaml' ? `^${key}:` : `^  "${key}":`, 'm'));
    const el = area.current;
    if (at < 0 || !el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(at, text.indexOf('\n', at));
    const line = text.slice(0, at).split('\n').length - 1;
    el.scrollTop = Math.max(0, line - 2) * parseFloat(getComputedStyle(el).lineHeight);
    el.scrollIntoView({ block: 'nearest' });
  };
  const upload = async (f?: File) => {
    if (!f) return;
    if (f.size > MAX_FILE) return toast('That file is too large for a rules file', 'bad');
    const raw = await f.text();
    const as: Format = /\.json$/i.test(f.name) ? 'json' : 'yaml';
    if (edited && !(await confirm('Replace your edits?', `The text in the editor will be replaced by ${f.name}. Nothing is saved yet.`, 'Replace'))) return;
    setFormat(as); setOriginal(toText(data.rules, as, data.help)); change(raw);
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url; a.download = 'whatsapp-rules.' + format; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const send = (save: boolean) => api<{ changes: Change[] }>('/api/studio/rules', {
    method: 'PUT', body: { revision: data.revision, rules: fromText(text, format), save },
  });
  const save = async () => {
    setError('');
    try {
      const { changes } = await send(false);
      if (!changes.length) { toast('Nothing to change. These rules are already in force.'); return; }
      if (!(await confirm('Save these rules?', <span className="rl-diff">{changes.map(c => <span key={c.rule}>
        <strong>{c.rule}</strong><del>{shown(c.before)}</del><ins>{shown(c.after)}</ins></span>)}</span>, `Save ${count(changes.length, 'change')}`))) return;
      await send(true);
      toast('Rules saved. The next message uses them.', 'ok');
      await load(format);
    } catch (e) { setError((e as Error).message); }
  };

  return <div className="rl">
    <section className="panel rl-flow" aria-label="How a message is handled">
      <div className="rl-head"><h3>How a message is handled</h3><small>In force now</small></div>
      <ol>
        {!flow && <li role="alert" className="rl-foot">One of the current rules has the wrong type. Fix it in the editor and save.</li>}
        {flow?.map(s => <li key={s.key}>
          <button type="button" onClick={() => open(s.key)} title={`Show ${s.key} in the editor`}>
            <strong>{s.title}</strong>{s.lines.filter(Boolean).map((l, i) => <span key={i}>{l}</span>)}
          </button>
        </li>)}
      </ol>
      <div className="rl-fixed"><strong>Always on</strong><small>Safety rules. A file cannot change them.</small>
        <ul>{FIXED.map(x => <li key={x}>{x}</li>)}</ul></div>
    </section>

    <section className="panel rl-edit" aria-label="Edit the rules">
      <div className="rl-head">
        <Segmented label="File format" value={format} options={[['yaml', 'YAML'], ['json', 'JSON']]} onChange={v => switchTo(v as Format)} />
        <div className="btn-row">
          <input ref={file} type="file" hidden accept=".yaml,.yml,.json" aria-label="Rules file"
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; void upload(f); }} />
          <button type="button" className="btn small" onClick={() => file.current?.click()}>Upload</button>
          <button type="button" className="btn small" onClick={download}>Download</button>
          <Btn className="small" onClick={reload}>Reload</Btn>
          <Btn className="small primary" disabled={!edited || !!problem} onClick={save}>Review and save</Btn>
        </div>
      </div>
      <textarea ref={area} className="code" aria-label={`WhatsApp rules as ${format.toUpperCase()}`} aria-invalid={!!problem} spellCheck={false}
        value={text} onChange={e => change(e.target.value)} />
      <div className="rl-foot">
        {problem ? <span role="alert" className="error">{problem}</span>
          : error ? <ul role="alert" className="error">{error.split('; ').map(x => <li key={x}>{x}</li>)}</ul>
            : <span>{edited ? 'Unsaved edits. You see every change before it is saved.' : 'Saved rules apply to the next message, with no restart. Your own comments are not kept.'}</span>}
        <span>Projects: {data.projects.join(', ') || 'none'} · <button type="button" className="rl-link" onClick={() => go('config')}>Backups and restore</button></span>
      </div>
    </section>
  </div>;
}

'use client';
// Avatar lab: try the 3D Dnyan AI from every angle, with every emotion and activity (POC playground).
import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { cx } from '@/lib/format';
import { Body, Panel } from '@/components/ui';
import { ACTIVITIES, EMOTIONS, VIEWS, ACTIVITY_EMOTION, type Activity, type BotView, type Emotion } from '@/components/DnyanBot3D';

const DnyanBot3D = dynamic(() => import('@/components/DnyanBot3D'), { ssr: false, loading: () => <div className="dbot dbot-loading"><img src="/mark.svg" alt="" /></div> });

export default function AvatarLab() {
  const [view, setView] = useState<BotView>('third');
  const [emotion, setEmotion] = useState<Emotion | 'auto'>('auto');
  const [activity, setActivity] = useState<Activity>('none');
  const [stickers, setStickers] = useState<{ id: string; label: string }[]>([]);
  useEffect(() => { fetch('/stickers/index.json').then(r => r.ok ? r.json() : []).then(setStickers).catch(() => {}); }, []);
  const shown = emotion === 'auto' ? ACTIVITY_EMOTION[activity] : emotion;
  return (
    <div className="lab-fit">
      <Panel className="lab-stage" title={<h2 className="qtitle">Dnyan AI · 3D avatar <span className="muted small">{VIEWS.find(v => v[0] === view)?.[1]} · {EMOTIONS.find(e => e[0] === shown)?.[1]} · {ACTIVITIES.find(a => a[0] === activity)?.[1]}</span></h2>}
        right={<div className="seg" role="group" aria-label="Camera">{VIEWS.map(([k, l]) => <button key={k} className={cx(view === k && 'on')} aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}</div>}>
        <Body className="lab-body">
          <DnyanBot3D view={view} emotion={emotion} activity={activity} interactive followPointer className="lab-bot" label={`Dnyan AI, ${shown}`} />
          <p className="qhint muted small">Drag to orbit, scroll to zoom, click Dnyan to say hi. Camera buttons fly to a fixed angle; 3rd person orbits slowly.</p>
        </Body>
      </Panel>
      <Panel className="lab-side" title="Emotion">
        <Body>
          <div className="lab-grid">
            <button className={cx('lab-chip', emotion === 'auto' && 'on')} onClick={() => setEmotion('auto')}>Auto <small>from activity</small></button>
            {EMOTIONS.map(([k, l]) => <button key={k} data-emo={k} className={cx('lab-chip', emotion === k && 'on')} onClick={() => setEmotion(k)}>{l}</button>)}
          </div>
          <h3 className="lab-h">Activity</h3>
          <div className="lab-grid">
            {ACTIVITIES.map(([k, l]) => <button key={k} className={cx('lab-chip', activity === k && 'on')} onClick={() => setActivity(k)}>{l}</button>)}
          </div>
          <h3 className="lab-h">Where it shows</h3>
          <ul className="lab-list small">
            <li><b>Agents</b>: when nothing is running, Dnyan idles in the map (asleep 23:00–07:00 IST, otherwise reading, watching, tea or thinking).</li>
            <li><b>Sidebar</b>: the mood badge follows the system (failures → worried, a question waiting → surprised, quota low → sleepy, task done → happy, WhatsApp down → sad). Click Dnyan to talk.</li>
          </ul>
          <h3 className="lab-h">Stickers <span className="muted small">512 px · WebP</span></h3>
          {stickers.length ? <div className="lab-stickers">{stickers.map(s => (
            <a key={s.id} href={`/stickers/${s.id}.webp`} download={`dnyan-${s.id}.webp`} title={`Download ${s.label} sticker`} onClick={() => setEmotion(s.id as Emotion)}>
              <img src={`/stickers/${s.id}.webp`} alt={`Dnyan ${s.label}`} loading="lazy" /><span>{s.label}</span></a>))}</div>
            : <p className="muted small">No optional stickers installed.</p>}
          <p className="muted small">WhatsApp sticker replies are off until you approve them.</p>
        </Body>
      </Panel>
    </div>
  );
}

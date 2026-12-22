'use client';
// Empty-state scene: when no agent is running, Dnyan AI is shown "off duty" doing something
// (sleeping at night, otherwise reading, watching the server, having tea or thinking), changing every 40 s.
import { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import type { Activity } from './DnyanBot3D';

const DnyanBot3D = dynamic(() => import('./DnyanBot3D'), { ssr: false, loading: () => <div className="dbot dbot-loading"><img src="/mark.svg" alt="" /></div> });

const DAY: Activity[] = ['reading', 'watching', 'tea', 'thinking'];
const LINE: Record<string, string> = {
  sleeping: 'Dnyan is asleep. Nothing is running, so it is catching some rest.',
  reading: 'Dnyan is reading the runbooks while no agent is running.',
  watching: 'Dnyan is keeping an eye on localhost. All quiet.',
  tea: 'Dnyan is on a tea break. No agents running.',
  thinking: 'Dnyan is thinking about what to improve next.',
  wave: 'Hi! Send "dnyan …" on WhatsApp to give me a task.',
};
const istHour = () => (new Date().getUTCHours() + 5 + (new Date().getUTCMinutes() + 30 >= 60 ? 1 : 0)) % 24;
const pick = () => { const h = istHour(); if (h >= 23 || h < 7) return 'sleeping' as Activity; return DAY[Math.floor(Date.now() / 40_000) % DAY.length]; };

export default function DnyanIdle({ note }: { note?: string }) {
  const [act, setAct] = useState<Activity>('reading');
  const [waved, setWaved] = useState(0);
  useEffect(() => { setAct(pick()); const id = setInterval(() => setAct(pick()), 10_000); return () => clearInterval(id); }, []);
  const shown: Activity = Date.now() - waved < 2500 ? 'wave' : act;
  return (
    <div className="dnyan-idle">
      <DnyanBot3D activity={act} emotion="auto" view="third" interactive followPointer label={`Dnyan AI, ${act}`} onPoke={() => setWaved(Date.now())} className="dnyan-idle-bot" />
      <div className="dnyan-idle-cap">
        <span className="dnyan-idle-tag">OFF DUTY</span>
        <p>{LINE[shown]}</p>
        {note && <p className="muted small">{note}</p>}
        <p className="muted small">Click Dnyan to say hi · drag to look around</p>
      </div>
    </div>
  );
}

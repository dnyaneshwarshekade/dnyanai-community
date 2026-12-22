'use client';
import { useEffect, useState } from 'react';
import { api, setUnauthorizedHandler } from '@/lib/api';
import { TABS, type Tab } from '@/components/admin';
import Login from '@/components/Login';
import Shell from '@/components/Shell';
import { UiProvider } from '@/components/ui';
import UplinkLoader from '@/components/fx/UplinkLoader';
import dynamic from 'next/dynamic';
import Live from '@/views/Live';
import Agents from '@/views/Agents';
import Brain from '@/views/Brain';
import Tasks from '@/views/Tasks';
import Providers from '@/views/Providers';

import Access from '@/views/Access';
import Services from '@/views/Services';

import Setup from '@/views/Setup';
import Config from '@/views/Config';
import AvatarLab from '@/views/AvatarLab';

const TeamOffice = dynamic(() => import('@/views/TeamOffice'), { ssr: false });
const Media = dynamic(() => import('@/views/Media'), { ssr: false });
const Automation = dynamic(() => import('@/views/Automation'), { ssr: false });
const Engines = dynamic(() => import('@/views/Engines'), { ssr: false });

const VIEWS: Record<Tab, () => JSX.Element> = {
  live: Live, agents: Agents, teams: () => <TeamOffice />, studio: () => <Automation />, engines: () => <Engines />, media: () => <Media />, brain: Brain, tasks: Tasks, providers: Providers, access: Access,
  services: Services, config: Config, avatar: AvatarLab,
};
const HASH_ALIAS: Record<string, string> = { history: 'services', asana: 'tasks', autopilot: 'studio', backup: 'studio', projects: 'studio' };
const tabFromHash = (): Tab => {
  const root = location.hash.slice(1).split('/')[0];
  const t = HASH_ALIAS[root] || root;
  return (t in TABS ? t : 'live') as Tab;
};

export default function Page() {
  const [user, setUser] = useState<string | null | undefined>(undefined); // undefined = checking
  const [setup, setSetup] = useState(false);
  const identify = () => api('/api/me').then(me => {
    setSetup(!!me.setupOnly); setUser(me.user || 'token');
  }).catch(() => setUser(null));
  const [tab, setTab] = useState<Tab>('live');

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    setTab(tabFromHash());
    const onHash = () => setTab(tabFromHash());
    window.addEventListener('hashchange', onHash);
    void identify();
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const View = VIEWS[tab];
  return (
    <UiProvider>
      {user === undefined ? <UplinkLoader />
        : user === null ? <Login onIn={identify} />
        : setup ? <Setup onLogout={async () => { await api('/api/logout', { method: 'POST' }); setUser(null); }} />
        : <Shell user={user} tab={tab} onLogout={() => setUser(null)}><View key={tab} /></Shell>}
    </UiProvider>
  );
}

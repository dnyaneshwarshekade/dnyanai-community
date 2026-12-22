import type { ReactNode } from 'react';
import { Radar, RefreshCw } from 'lucide-react';
import { Btn, Panel, Stat } from '@/components/ui';

interface PageProps {
  switcher: ReactNode;
  title: string;
  description?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  reload: () => unknown;
  children: ReactNode;
}

export function AutopilotPage({ switcher, title, description, status, actions, reload, children }: PageProps) {
  return <div className="pg pilot">
    <Panel className="pilot-header" title={<h2 className="qtitle"><Radar size={17} aria-hidden />{title}</h2>}
      right={<div className="btn-row">
        {actions}
        <Btn className="small" onClick={reload} aria-label="Refresh"><RefreshCw size={14} />Refresh</Btn>
      </div>}>
      <div className="pilot-toolbar">
        {switcher}
        {status}
        {description && <div className="muted small pilot-caption">{description}</div>}
      </div>
    </Panel>
    <div role="region" className="pilot-content" aria-label={title}>{children}</div>
  </div>;
}

type Metric = {
  name: string; value: ReactNode; tone?: 'info'|'ok'|'warn'|'bad'|'violet';
  selected?: boolean; onClick?: () => void;
};

export function Metrics({ items }: {items: Metric[]}) {
  return <div className="grid stats pg-stats pilot-metrics">
    {items.map(({name, value, tone='info', selected, onClick}) => onClick
      ? <button type="button" className={`stat ${tone}${selected ? ' on' : ''}`} key={name}
          aria-pressed={selected} onClick={onClick}>
          <span className="label">{name}</span><span className="value">{value}</span>
        </button>
      : <Stat key={name} label={name} value={value} tone={tone} />)}
  </div>;
}

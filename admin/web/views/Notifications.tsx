'use client';
import { useCallback, useEffect, useState } from 'react';
import { useAdmin } from '@/components/admin';
import { usePoll } from '@/components/ui';
import { api } from '@/lib/api';
import QuotaMonitor from './QuotaMonitor';

type Deliveries = {
  received:number; sent:number; pending:number; uncertain:number;
  groups:{label:string;status:string;count:number;at:number}[];
};
export default function Notifications() {
  const {auto} = useAdmin();
  const [data,setData] = useState<Deliveries>();
  const [error,setError] = useState('');
  const load = useCallback(async()=>{
    try { setData(await api<Deliveries>('/api/studio/deliveries')); setError(''); }
    catch(e) { setError((e as Error).message); }
  },[]);
  useEffect(()=>{void load()},[load]);
  usePoll(load,30000,auto);
  return <div className="sa-notifications">
    <section className="panel panel-body sa-card">
      <div className="btn-row"><h2>WhatsApp activity · last 24 hours</h2>
        <button className="btn" onClick={load}>Refresh</button></div>
      {error ? <p role="alert">{error}</p> : !data ? <p>Loading activity…</p> : <>
        <div className="sa-summary">{Object.entries({Processed:data.received,Sent:data.sent,Pending:data.pending,Unconfirmed:data.uncertain}).map(([label,n])=>
          <div key={label}>{label}<strong>{n}</strong></div>)}</div>
        {data.uncertain>0 && <p role="status">Check unconfirmed activity in WhatsApp before retrying. Nothing here is automatically resent.</p>}
        {data.groups.length>0 ? <div style={{overflowX:'auto'}}><table>
          <thead><tr><th>Workflow</th><th>State</th><th>Count</th><th>Last update</th></tr></thead>
          <tbody>{data.groups.map(g=><tr key={g.label+g.status}><td>{g.label}</td><td>{g.status==='received'?'processed':g.status}</td><td>{g.count}</td><td>{new Date(g.at).toLocaleString()}</td></tr>)}</tbody>
        </table></div> : <p>No recent activity.</p>}
        <small>Counts reflect bridge jobs. A send receipt does not confirm the recipient read the message.</small>
      </>}
    </section>
    <div className="panel panel-body"><QuotaMonitor notifications accounts={[]} quotas={{}} hours={1} at={0} failed={false}/></div>
  </div>;
}

'use client';

import {useEffect, useState} from 'react';
import {api} from '@/lib/api';

type Report = {
  revision:string; status:string; checked:number; started:number; finished:number;
  stages:Record<string,string>; runner:string; github:string; uptime:string;
  latest?:Report & {event:string;branch:string;run:[number, number]};
  queued?:number; queueError?:string;
  attempts:number; external:string; link?:string;
};
const when=(stamp:number)=>stamp?new Date(stamp*1000).toLocaleString():'Pending';

export default function Checks(){
  const [data,setData]=useState<Report>();
  const [error,setError]=useState(false);
  useEffect(()=>{
    let current=true;
    async function refresh(){
      try{
        const result=await api<Report>('/api/studio/ci');
        if(current){setData(result);setError(false);}
      } catch {if(current)setError(true);}
    }
    void refresh();
    const timer=setInterval(refresh,30000);
    return ()=>{current=false;clearInterval(timer);};
  },[]);
  if(!data)return <p role="status">{error?'CI status unavailable. Retrying in 30 seconds.':'Loading checks…'}</p>;
  const latest=data.latest;
  const stale=Date.now()-data.checked*1000>600000;
  return <div className="sa-list">
    {(error||stale)&&<p role="alert">Last update is stale. Check the CI service.</p>}
    <section className="panel panel-body sa-card">
      <div className="btn-row"><strong>Continuous integration</strong><span className="pill">{data.status}</span></div>
      <div>master · <code>{data.revision.slice(0,10)||'pending'}</code> · ARM64 · One job at a time</div>
      <small>Started {when(data.started)} · Finished {when(data.finished)} · Attempt {data.attempts}</small>
      {Object.entries(data.stages).map(([name,state])=><div key={name} className="btn-row" style={{justifyContent:'space-between'}}>
        <span>{name}</span><strong>{state}</strong>
      </div>)}
    </section>
    <section className="panel panel-body sa-card">
      <div className="btn-row"><strong>Branches and pull requests</strong><span className="pill">{data.queued??0} active jobs</span></div>
      {data.queueError&&<p role="alert">{data.queueError}</p>}
      {latest ? <>
        <div style={{overflowWrap:'anywhere'}}>{latest.event.replaceAll('_',' ')} · {latest.branch} · <code>{latest.revision.slice(0,10)}</code></div>
        <strong>{latest.status}</strong>
        {Object.entries(latest.stages??{}).map(([name,state])=><div key={name} className="btn-row" style={{justifyContent:'space-between'}}>
          <span>{name}</span><strong>{state}</strong>
        </div>)}
        <div>{latest.runner} · {latest.github}</div>
        <a href={`https://github.com/dnyaneshwarshekade/dnyanai-community/actions/runs/${latest.run[0]}`} target="_blank" rel="noreferrer">Latest run ↗</a>
      </> : <small>Waiting for the first branch or pull request build.</small>}
    </section>
    <section className="panel panel-body sa-card">
      <strong>Master runner and GitHub</strong>
      <div>{data.runner}</div><div>{data.github}</div>
      <a href="https://github.com/dnyaneshwarshekade/dnyanai-community/actions" target="_blank" rel="noreferrer">GitHub Actions ↗</a>
    </section>
    <section className="panel panel-body sa-card">
      <strong>Uptime</strong>
      <div>Server probe · {data.uptime}</div><div>External probe · {data.external}</div>
      <small>Updated {when(data.checked)} · Refreshes every 30 seconds</small>
    </section>
  </div>;
}

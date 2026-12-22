'use client';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@/lib/api';
import { type Build, frontend, label, releaseKey, repo, stateOf } from '@/lib/version';
import { useUi } from './ui';

function details(name:string, build:Build) {
  return <section>
    <strong>{name}</strong>
    <p><code>{label(build)}</code> {build.dirty && '· Uncommitted changes'}</p>
    {build.branch && <p>Branch · {build.branch}</p>}
    {build.builtAt && <p>Built · {new Date(build.builtAt).toLocaleString()}</p>}
    {/^[0-9a-f]{7,40}$/.test(build.commit) &&
      <a className="btn small" href={repo+'/commit/'+build.commit} target="_blank" rel="noreferrer">View commit</a>}
  </section>;
}

export default function VersionBadge() {
  const {modal}=useUi();
  const [backend,setBackend]=useState<Build>();
  const [failed,setFailed]=useState(false);
  const [dismissed,setDismissed]=useState('');
  const [unseen,setUnseen]=useState(false);
  const first=useRef('');
  useEffect(()=>{
    try {setUnseen(localStorage.getItem('dnyan-release-seen')!==frontend.version)} catch {}
    let active=true, pending=false;
    const load=async()=>{
      if(document.hidden || pending)return;
      pending=true;
      try {
        const result=await api<Build>('/api/version',{signal:AbortSignal.timeout(12000)});
        if(!active)return;
        if(!result.version || typeof result.commit!=='string')throw Error();
        if(!first.current)first.current=releaseKey(result);
        setBackend(result);setFailed(false);
      }catch{if(active)setFailed(true)}
      finally{pending=false}
    };
    void load();
    const timer=setInterval(load,300000);
    window.addEventListener('focus',load);
    document.addEventListener('visibilitychange',load);
    return ()=>{active=false;clearInterval(timer);window.removeEventListener('focus',load);document.removeEventListener('visibilitychange',load)};
  },[]);
  const status=stateOf(frontend,backend,failed);
  const color=status==='Builds match'?'ok':status==='Frontend and backend differ'?'warn':
    failed || frontend.dirty || backend?.dirty?'bad':'fg-muted';
  const show=()=>modal('DnyanAI · '+frontend.version,<div style={{display:'grid',gap:16,overflowWrap:'anywhere'}}>
    <strong>{status}</strong>
    {details('Frontend',frontend)}
    {backend && details(failed?'Last known backend':'Backend',backend)}
    <details onToggle={e=>{
      if(!e.currentTarget.open)return;
      setUnseen(false);
      try {localStorage.setItem('dnyan-release-seen',frontend.version)} catch {}
    }}>
      <summary style={{cursor:'pointer'}}>What’s new {unseen && '· New'}</summary>
      {(process.env.NEXT_PUBLIC_NOTES||'').split('\n## ').slice(1).map(section=>{
        const [title,...lines]=section.split('\n');
        return <section key={title}><h3>{title}</h3>{lines.filter(Boolean).map((line,i)=><p key={i}>{line.replace(/^- /,'• ')}</p>)}</section>;
      })}
      <a className="btn small" href={repo+'/blob/'+(frontend.commit==='dev'?'master':frontend.commit)+'/CHANGELOG.md'} target="_blank" rel="noreferrer">Changelog</a>
    </details>
  </div>);
  const key=backend && releaseKey(backend);
  return <>
    <button className="side-item" onClick={show} title={label(frontend)+' · '+status} aria-label={'Release details '+label(frontend)+' · '+status}>
      <span style={{width:18,textAlign:'center',color:'rgb(var(--'+color+'))'}} aria-hidden>●</span>
      <span className="nav-text">{label(frontend)} {unseen && <small>New</small>}</span>
    </button>
    {backend && !failed && key!==first.current && key!==dismissed && createPortal(
      <div role="status" className="panel panel-body btn-row" style={{position:'fixed',bottom:16,right:16,zIndex:100,maxWidth:'calc(100vw - 32px)'}}>
        Dashboard updated to {label(backend)}. Reload when ready.
        <button className="btn primary" onClick={()=>location.reload()}>Reload</button>
        <button className="btn" onClick={()=>setDismissed(key!)}>Dismiss</button>
      </div>, document.body)}
  </>;
}

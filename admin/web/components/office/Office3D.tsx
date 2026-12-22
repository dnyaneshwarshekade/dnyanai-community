'use client';
import { useEffect, useRef, type CSSProperties } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ListTree, X } from 'lucide-react';
import type { OfficeMapProps } from '../../lib/officeMap';
import { mountOffice } from './three/scene';
import { edgeHit, teamHit } from './three/overlay';

const button:CSSProperties={
  alignItems:'center',display:'inline-flex',justifyContent:'center',color:'#ddecff',
  background:'#1a1e26ef',border:'1px solid #4d5360',borderRadius:8,padding:7,
  touchAction:'none',userSelect:'none',cursor:'pointer',height:34,minWidth:34,
};
const line:CSSProperties={...button,width:'100%',height:'auto',minHeight:38,textAlign:'left',justifyContent:'flex-start',
  border:'none',borderRadius:4,fontSize:12,touchAction:'manipulation',gap:8,overflowWrap:'anywhere'};

function Directory(p:OfficeMapProps) {
  const summary=useRef<HTMLElement>(null);
  const list=useRef<HTMLDetailsElement>(null);
  const close=()=>{
    if(list.current)list.current.open=false;
    summary.current?.focus({preventScroll:true});
  };
  return <details ref={list} style={{position:'absolute',left:10,top:10,zIndex:2,maxWidth:'calc(100% - 20px)'}}
    onKeyDown={e=>{if(e.key==='Escape')close()}}>
    <summary ref={summary} aria-label="3D office directory" title="Office directory" style={{...button,listStyle:'none'}}>
      <ListTree size={17} aria-hidden/>
    </summary>
    <div style={{background:'#15181ff7',position:'relative',border:'1px solid #4d5360',borderRadius:10,padding:8,width:300,
      maxWidth:'100%',maxHeight:'min(46vh, 340px)',overflow:'auto',color:'#e8f3ff',marginTop:4,boxShadow:'0 8px 35px #0006'}}>
      <header style={{display:'flex',alignItems:'center',justifyContent:'space-between',fontSize:13,paddingLeft:7}}>
        <strong>Office directory</strong>
        <button type="button" style={button} onClick={close} aria-label="Close directory"><X size={15}/></button>
      </header>
      {p.teams.map(t=><button type="button" key={t.id} style={line} onClick={()=>{p.onTeam(t.id);close()}}>
        <span style={{background:t.color,width:8,height:8,flexShrink:0,borderRadius:'50%'}}/>{teamHit(t).label}
      </button>)}
      {!!p.agents.length && <details style={{marginTop:6}}><summary style={{padding:6,cursor:'pointer'}}>Employees · {p.agents.length}</summary>
        {p.agents.map(a=><button type="button" key={a.id} style={line} onClick={()=>{p.onAgent(a.id);close()}}>
          {a.name} · {p.teams.find(t=>t.id===a.teamId)?.short} · {a.status}
        </button>)}
      </details>}
      {p.connections && !!p.edges.length && <details style={{marginTop:6}}><summary style={{padding:6,cursor:'pointer'}}>Connections · {p.edges.length}</summary>
        <p style={{fontSize:12,padding:6}}>Lines follow visible participants. Select a record to inspect its task.</p>
        {p.edges.map(e=><button type="button" key={e.id} style={line} onClick={()=>{p.onEdge(e.id);close()}}>{edgeHit(e,p.teams).label}</button>)}
      </details>}
    </div>
  </details>;
}

export default function Office3D(p:OfficeMapProps) {
  const host=useRef<HTMLDivElement>(null);
  const scene=useRef<ReturnType<typeof mountOffice>|null>(null);
  const current=useRef(p);
  current.current=p;
  useEffect(()=>{
    try {
      const s=mountOffice(host.current!,current.current);
      scene.current=s;
      return ()=>{scene.current=null;s.dispose()};
    } catch {
      current.current.onFallback('WebGL2 is unavailable. Showing the 2D office.');
    }
  },[]);
  useEffect(()=>{scene.current?.sync(p)},[p]);
  return <section aria-label="Virtual office in 3D" style={{height:'100%',width:'100%',position:'relative',overflow:'hidden',background:'#12151c',isolation:'isolate'}}>
    <div ref={host} style={{position:'absolute',inset:0}}/>
    <Directory {...p}/>
    {p.camera==='first' && <>
      <div style={{position:'absolute',bottom:12,left:12,right:138,color:'#ddecff',fontSize:11,pointerEvents:'none'}}>
        <span style={{background:'#181c23e8',padding:'5px 8px',borderRadius:5,lineHeight:'23px'}}>
          Drag to look · WASD to walk · Esc to exit
        </span>
      </div>
      <div role="group" aria-label="Walk through the office" style={{position:'absolute',bottom:12,right:12,display:'grid',gridTemplateColumns:'repeat(3, 36px)',gap:4}}>
        {([['w','Walk forward',ChevronUp],['a','Step left',ChevronLeft],['s','Walk back',ChevronDown],['d','Step right',ChevronRight]] as const).map(([code,label,Icon])=>
          <button type="button" key={code} style={{...button,gridColumn:code==='w'?2:code==='a'?1:undefined}} aria-label={label}
            onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);scene.current?.key(code,true)}}
            onLostPointerCapture={()=>scene.current?.key(code,false)}
            onPointerCancel={()=>scene.current?.key(code,false)}
            onPointerUp={()=>scene.current?.key(code,false)}
            onKeyDown={e=>{if(e.key===' '||e.key==='Enter')scene.current?.key(code,true)}}
            onKeyUp={()=>scene.current?.key(code,false)}
            onBlur={()=>scene.current?.key(code,false)}><Icon size={17}/></button>
        )}
      </div>
    </>}
  </section>
}


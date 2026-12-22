'use client';
import {useMemo, useState} from 'react';
import { queues, type Queue } from '@/lib/officeTables';
import { analytics } from '@/lib/officeAnalysis';
import { origin } from '@/lib/office';
import { type Context, Events, ConnectionList, count, duration, Metric, money, nameOf, NoData, TaskRow, when } from './display';

function UnassignedTasks({c,tasks}:{c:Context;tasks:Context['p']['tasks']}){
  const [limit,more]=useState(10);
  return <>{tasks.slice(0,limit).map(t=><TaskRow key={t.id} t={t} c={c}/>)}
    {!tasks.length && <NoData>No unassigned tasks in this selection.</NoData>}
    {tasks.length>limit && <button onClick={()=>more(limit+20)}>Show more tasks</button>}</>
}
const measures={ actions:'Activities', searches:'Research', tokens:'Tokens', success:'Successful', failedOps:'Failed', response:'Response time', wait:'Dependency delay' };
export default function OfficeAnalytics({c,lower,investigate}:{c:Context;lower:number;investigate:(queue:Queue)=>void}){
  const a=useMemo(()=>analytics(c.p,lower),[c.p,lower]);
  const [source,setSource]=useState('');
  const [intervalTeam,setIntervalTeam]=useState('');
  const selected=a.heat.find(row=>row.id===intervalTeam);
  const [metric,setMetric]=useState<keyof typeof measures>('actions');
  const max=Math.max(1,...a.teams.map(d=>d[metric]||0));
  const high=Math.max(1,...a.bins.map(b=>b.actions));
  const hot=Math.max(1,...a.heat.flatMap(r=>r.cells.map(x=>x.actions)));
  const alpha=(n:number)=>n?Math.round(40+215*Math.sqrt(n/hot)).toString(16).padStart(2,'0'):'00';
  return <div className="of-analytics">
    <div className="of-metrics">
      <Metric title="Activities" value={count(a.activities.length)}/>
      <Metric title="Multi-team tasks" value={a.multi.length}/>
      <Metric title="Avg. completion" value={duration(a.complete)}/>
      <Metric title="Recorded handoffs" value={a.handoffs}/>
      <Metric title="Successful" value={count(a.success)}/>
      <Metric title="Exit warnings" value={count(a.warnings)}/>
      <Metric title="Failed" value={count(a.failures)}/>
      <Metric title="Tokens observed" value={count(a.usage)}/>
    </div>
    <div className="of-chart-grid">
      <section className="of-chart of-wide">
        <h3>Coverage · {count(c.p.tasks.length)} tasks</h3>
        <div className="of-metrics">
          <Metric title="No department" value={count(a.unassigned.length)}/>
          <Metric title="Owner unknown" value={count(a.unknownOwner)}/>
          <Metric title="Metered tasks" value={count(a.metered)}/>
          <Metric title="Priced tasks" value={count(a.priced)}/>
          <Metric title="Department tokens" value={count(a.usage==null?null:a.allocatedTokens)}/>
          <Metric title="Unallocated tokens" value={count(a.unallocatedTokens)}/>
        </div>
        <p className="of-hint">Only observed usage in this window is included. Department shares may be estimated. Missing metering and prices are unknown.</p>
        <nav className="of-line of-queues" aria-label="Investigate tasks">
          {Object.entries(queues).map(([key,title])=><button key={key} onClick={()=>investigate(key as Queue)}>{title} ↗</button>)}
        </nav>
        <small>Open the matching tasks in Table. Queues use the full recorded history of each task in this window.</small>
        <details className="of-intervals">
          <summary>Review unassigned work · {count(a.review.length)} activities</summary>
          <label>Source <select value={source} onChange={e=>setSource(e.target.value)}>
            <option value="">All sources</option>
            {Array.from(new Set(c.p.tasks.map(t=>t.source))).sort().map(s=><option key={s}>{s}</option>)}
          </select></label>
          <h4>Tasks with no department</h4>
          <UnassignedTasks c={c} tasks={a.unassigned.filter(t=>!source||t.source===source)} key={source}/>
          <h4>Unclassified activities · open for evidence and correction</h4>
          <Events key={'events-'+source} c={c} rows={a.review.filter(e=>!source||e.source===source)} empty="No unclassified activity in this selection."/>
        </details>
      </section>
      <section className="of-chart of-wide">
        <h3>Waiting and blocked · longest observed wait first</h3>
        {a.triage.length?a.triage.map(({t,age})=><button className="of-item" key={t.id} onClick={()=>c.pick({task:t.id},'Errors and blockers')}>
          <span><strong>{t.id} · {t.title}</strong><small>{t.owner||'Owner unknown'} · {t.teamIds.map(id=>nameOf(c.p,id)).join(', ')||'No department'} · Last activity {when(t.last)}</small></span>
          <strong>{duration(age)}</strong></button>):<NoData>No open waits recorded for these tasks.</NoData>}
      </section>
      <section className="of-chart"><header><h3>Department workload</h3>
        <select value={metric} aria-label="Compare departments by" onChange={e=>setMetric(e.target.value as keyof typeof measures)}>{Object.entries(measures).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></header>
        <div className="of-bar-chart">{[...a.teams].sort((x,y)=>(y[metric]??-1)-(x[metric]??-1)).map(d=>
          <button key={d.id} className="of-bar" onClick={()=>c.pick({team:d.id})}><span>{d.short}</span>
          <i><b style={{width:100*(d[metric]||0)/max+'%',background:d.color}}/></i>
          <strong>{metric==='wait'||metric==='response'?duration(d[metric]):count(d[metric])}</strong></button>)}</div>
        <p className="of-hint">{a.unclassified} activities unclassified. A shared operation is counted once overall. Department token splits are estimates. Response starts at intake and ends at first observed department activity.</p>
      </section>
      <section className="of-chart"><header><h3>Activity over time</h3><small>24 intervals</small></header>
        <div className="of-histogram" role="img" aria-label="Recorded operations and failures over time">{a.bins.map((b,i)=><div key={i} title={when(b.at)+' · '+b.actions+' operations · '+b.research+' research · '+b.failed+' failed'}>
          <i style={{height:100*b.actions/high+'%'}}><b style={{height:100*b.failed/Math.max(1,b.actions)+'%'}}/></i>
        </div>)}</div>
        <div className="of-line"><small>{when(a.bins[0].at)}</small><div className="of-spacer"/><small>{when(c.p.clock)}</small></div>
        <p className="of-hint">Blue counts the latest state of each operation. Red marks failures.</p>
        <h3>Bottlenecks</h3>
        {a.delays.length?<ConnectionList edges={a.delays.slice(0,8)} c={c}/>:<NoData>No department waits recorded in this range.</NoData>}
        {a.pending.slice(0,4).map(t=><TaskRow key={t.id} c={c} t={t}/>)}
      </section>
      <section className="of-chart of-wide"><header><h3>Department activity heatmap</h3><small>Departments × 24 intervals</small></header>
        {a.heat.length?<div className="of-heatmap" role="group" aria-label="Recorded operations per department over time">
          {a.heat.map(r=><div className="of-heat-row" key={r.id}>
            <button className="of-heat-label" onClick={()=>c.pick({team:r.id})} title={nameOf(c.p,r.id)}>{r.short}</button>
            {r.cells.map((x,i)=><i key={i} data-failed={x.failed>0||undefined} data-waiting={x.waiting>0||undefined}
              style={{background:x.actions?r.color+alpha(x.actions):undefined}}
              title={r.short+' · '+when(a.bins[i].at)+' · '+x.actions+' operations'+(x.failed?' · '+x.failed+' failed':'')+(x.waiting?' · '+x.waiting+' waiting':'')}/>)}
          </div>)}
          <div className="of-heat-row of-heat-axis"><span/><small>{when(a.bins[0].at)}</small><small>{when(c.p.clock)}</small></div>
        </div>:<NoData>No department activity in this range.</NoData>}
        <p className="of-hint">Darker cells hold more operations. A red outline marks a failure and an amber dot marks a wait. A shared operation counts in each of its departments.</p>
        <details className="of-intervals">
          <summary>Activity and heatmap values by interval</summary>
          <label>Department <select value={selected?.id||''} onChange={e=>setIntervalTeam(e.target.value)}>
            <option value="">All departments including unassigned</option>
            {a.heat.map(row=><option key={row.id} value={row.id}>{row.short}</option>)}
          </select></label>
          <div tabIndex={0} aria-label="Interval values"><table>
            <caption>{selected?.short||'All activity'} · local time</caption>
            <thead><tr><th scope="col">Interval</th><th scope="col">Activities</th><th scope="col">Failed</th><th scope="col">Waiting</th></tr></thead>
            <tbody>{a.bins.map((bin,i)=>{
              const value=selected?.cells[i]||bin;
              return <tr key={i}><th scope="row">{when(bin.at)} – {when(a.bins[i+1]?.at??c.p.clock)}</th>
                <td>{value.actions}</td><td>{value.failed}</td><td>{value.waiting}</td></tr>
            })}</tbody>
          </table></div>
        </details>
      </section>
      <section className="of-chart"><h3>Critical paths</h3>
        {a.critical.length?a.critical.slice(0,8).map(x=><button key={x.taskId} className="of-item of-critical-item" onClick={()=>c.pick({task:x.taskId},'Dependencies')}>
          <span><strong>{x.cycle.length?'Cycle · '+x.cycle.map(k=>nameOf(c.p,k)).join(' ↔ '):[x.path[0].from,...x.path.map(e=>e.to)].map(k=>nameOf(c.p,k)).join(' → ')}</strong>
          <small>{x.task?.title||x.taskId} · {x.path.length} {x.path.length===1?'wait':'waits'}</small></span>
          <strong>{x.cycle.length?'—':duration(x.delay)}</strong></button>):<NoData>No dependency chains recorded in this range.</NoData>}
        <p className="of-hint">The longest chain of recorded waits within each task, by summed wait time. It is highlighted in orange on the map. Waits in different tasks are never joined.</p>
      </section>
      <section className="of-chart"><h3>Task costs</h3>
        {a.charges.length?a.charges.slice(0,10).map(({t,cost})=><button key={t.id} className="of-item" onClick={()=>c.pick({task:t.id})}><span>{t.title}<small>{[t.project,origin(t)].filter(Boolean).join(' · ')}</small></span><strong>{money(cost)}</strong></button>):<NoData>Cost estimates unavailable for this range.</NoData>}
        <h3>Cross-team tasks</h3>{a.multi.length?a.multi.slice(0,7).map(t=><TaskRow key={t.id} t={t} c={c}/>):<NoData/>}
      </section>
      <section className="of-chart"><h3>Recorded collaboration paths</h3>
        {a.paths.length?a.paths.slice(0,10).map(({id,edges})=><button key={id} className="of-item" onClick={()=>c.pick({task:edges[0].taskId,edge:edges[0].id})}>
          <span>{nameOf(c.p,edges[0].from)} → {nameOf(c.p,edges[0].to)}</span><strong>{edges.length}</strong></button>):<NoData>No recorded department pairs. Inferred links excluded.</NoData>}
        <h3>Repeated failures</h3>{a.recurring.length?a.recurring.slice(0,7).map(r=><button key={r.label} className="of-item" onClick={()=>c.pick({task:r.tasks[0]},'Errors and blockers')}>
          <span>{r.label}</span><strong>{r.tasks.length} tasks</strong></button>):<NoData>No repeated failure patterns.</NoData>}
        <p className="of-hint">Grouped by project, operation and error category. A matching pattern does not establish a common cause.</p>
      </section>
      <section className="of-chart of-resources"><h3>Resource access</h3>
        {a.resources.length?<div className="of-heat">{a.resources.slice(0,24).map(r=><div key={r.name} style={{background:'rgba(70,163,236,'+(.06+.35*r.uses/a.resources[0].uses)+')'}}>
          <strong>{r.name}</strong><small>{r.uses} operations · {r.agents} agents · {r.tasks} tasks</small></div>)}</div>:<NoData>No public resource labels.</NoData>}
        <p className="of-hint">Access frequency by redacted resource label. Private resource names may share a category. All times use your browser’s time zone.</p>
      </section>
    </div>
  </div>
}


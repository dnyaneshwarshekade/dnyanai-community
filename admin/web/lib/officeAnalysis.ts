import { successful, commandWarning, type Projection, active, criticalPaths, average, blocked, distinct, group, isActivity, tokens, total, usage as usageFor } from './office';

export { dependencyPath, criticalPaths } from './office';
export function analytics(p:Projection,lower:number) {
  // Limit operational counts to this window. Context before this time is still
  // present in the inspector for reconstructing the selected task from intake.
  const ops=p.operations.filter(e=>e.at>=lower && e.at<=p.clock);
  const activities=ops.filter(isActivity);
  const observed=p.edges.filter(e=>e.at>=lower);
  const completed=p.tasks.filter(t=>t.status==='completed' && t.ended>=lower);
  const failures=activities.filter(e=>e.status==='failed');
  const handoffs=observed.filter(e=>e.kind==='handoff' && !e.inferred);
  const paths=Array.from(group(observed.filter(e=>['assignment','handoff','collaboration'].includes(e.kind) && !e.inferred),e=>e.from+'|'+e.to),
    ([id,list])=>({id,edges:list})).sort((a,b)=>b.edges.length-a.edges.length);
  const resources=Array.from(group(activities.filter(e=>e.resource),e=>e.resource),
    ([name,rows])=>({name,uses:rows.length,tasks:distinct(rows.map(e=>e.taskId)).length,agents:distinct(rows.map(e=>e.agentId)).length})).sort((a,b)=>b.uses-a.uses);
  const recurring=Array.from(group(failures,e=>[e.project,e.tool||e.kind,e.error||e.summary].filter(Boolean).join(' · ')),([label,errors])=>({label,tasks:distinct(errors.map(e=>e.taskId))})).filter(v=>v.tasks.length>1).sort((a,b)=>b.tasks.length-a.tasks.length);
  const end=p.clock, start=lower||p.events[0]?.at||end;
  const bins=Array.from({length:24},(_,i)=>({at:start+(end-start)*i/24,actions:0,failed:0,waiting:0,research:0}));
  const slot=(at:number)=>Math.max(0,Math.min(23,Math.floor(24*(at-start)/Math.max(1,end-start))));
  // Department × interval counts. A shared operation counts once in each of its departments.
  const heat=p.departments.map(d=>({id:d.id,short:d.short,color:d.color,cells:bins.map(()=>({actions:0,failed:0,waiting:0}))}));
  const rowOf=new Map(heat.map(r=>[r.id,r]));
  for(const e of activities){
    const i=slot(e.at),bin=bins[i];
    bin.actions++;if(blocked(e.status))bin.waiting++;if(e.status==='failed')bin.failed++; if(e.research)bin.research++;
    for(const team of e.teams){const cell=rowOf.get(team)?.cells[i];if(!cell)continue;cell.actions++;if(e.status==='failed')cell.failed++;if(blocked(e.status))cell.waiting++}
  }
  const teams=p.departments.map(d=>{
    const rows=activities.filter(e=>e.teams.includes(d.id));
    const tasks=p.tasks.filter(t=>t.teamIds.includes(d.id));
    const contributions=tasks.flatMap(t=>t.contributions.filter(c=>c.id===d.id));
    return {...d,actions:rows.length,searches:rows.filter(e=>e.research).length,
      success:rows.filter(successful).length,failedOps:rows.filter(e=>e.status==='failed').length,
      tokens:tokens(usageFor(ops.filter(e=>e.teams.includes(d.id)),d.id)),wait:total(observed.filter(e=>e.kind==='dependency' && e.from===d.id).map(e=>e.delay)),
      response:average(contributions.filter(c=>c.started>=lower).map(c=>c.response))};
  }).sort((a,b)=>b.actions-a.actions);
  const usage=ops.filter(e=>e.kind==='usage');
  const measured=usage.filter(e=>e.input!=null || e.output!=null);
  const observedTokens=total(measured.flatMap(e=>[e.input,e.output]));
  const allocatedTokens=teams.reduce((sum,d)=>sum+(d.tokens??0),0);
  const review=activities.filter(e=>!e.teams.length);
  const openWaits=group(p.operations.filter(e=>blocked(e.status)),e=>e.taskId);
  const triage=p.tasks.filter(t=>blocked(t.status)).map(t=>{
    const waits=openWaits.get(t.id)||[];
    const since=waits.length?Math.min(...waits.map(e=>e.at)):null;
    return {t,since,age:since==null?null:Math.max(0,p.clock-since)};
  }).sort((x,y)=>(y.age??-1)-(x.age??-1));
  return {review,triage,allocatedTokens,unallocatedTokens:observedTokens==null?null:observedTokens-allocatedTokens,
    metered:distinct(measured.map(e=>e.taskId)).length,priced:distinct(usage.filter(e=>e.cost!=null).map(e=>e.taskId)).length,
    unassigned:p.tasks.filter(t=>!t.teamIds.length),unknownOwner:p.tasks.filter(t=>!t.owner).length,
    activities,teams,bins,warnings:activities.filter(commandWarning).length,failures:failures.length,success:activities.filter(successful).length,
    multi:p.tasks.filter(t=>t.teamIds.length>1),complete:average(completed.map(t=>t.duration)),
    pending:p.tasks.filter(t=>blocked(t.status)),open:p.tasks.filter(t=>active(t.status)),
    handoffs:handoffs.length,paths,resources,recurring,
    unclassified:review.length,
    usage:observedTokens,
    charges:p.tasks.map(t=>({t,cost:total(usage.filter(e=>e.taskId===t.id).map(e=>e.cost))})).filter(x=>x.cost!=null).sort((a,b)=>b.cost-a.cost),
    heat:heat.filter(r=>r.cells.some(c=>c.actions)),
    critical:criticalPaths(p.edges.filter(e=>e.at>=lower)).map(x=>({...x,task:p.tasks.find(t=>t.id===x.taskId)})),
    delays:observed.filter(e=>e.kind==='dependency').sort((a,b)=>(b.delay??-1)-(a.delay??-1)),
  };
}


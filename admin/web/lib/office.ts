import type { OfficeStatus, OfficeActivity, OfficeEdge, OfficeLink, OfficeTeam, OfficeAgent } from './officeMap';
import { floorLocation, isExtraTeam } from './officeMap';

export type Department = { id: string; name: string; short: string; color: string; responsibilities: string; lead?: string; roles?: string[] };
/** A single sanitized observation. Starts never contain later outcomes or usage. */
export type Observation = {
  id: number; at: number; taskId: string; record: string; event: string; kind: string;
  summary: string; status: OfficeStatus; source: string; teams: string[];
  method: string; evidence: string[]; confidence?: number; suggested?: string[];
  title?: string; project?: string; priority?: string;
  /** Display names resolved per read by the backend; never stored with the history. */
  threadTitle?: string; request?: string; projectName?: string; chat?: string; chatType?: 'group'|'direct'; progress?: number; parentTask?: string;
  agentId?: string; agent?: string; thread?: string; parentThread?: string; childThread?: string;
  link?: string; helper?: boolean; root?: boolean; by?: string; to?: string;
  correlation?: string; relationship?: string; fromTeam?: string; dependencyTeam?: string; dependencyTask?: string;
  tool?: string; resource?: string; resourceType?: string; query?: string; queries?:string[]; website?: string; verified?:boolean; threadUnavailable?:boolean; findingCount?:number; escalation?:boolean;
  research?: boolean; memoryCount?: number; memoryKinds?: string[];
  provider?: string; model?: string; input?: number; output?: number; cost?: number; usageBasis?: string;
  exitCode?: number; started?: number; ended?: number; duration?: number; error?: string; result?: string;
  /** A correction references a logical operation, never a precomputed future team. */
  corrects?: string;
};
export type OfficePage = {
  revision:number; generatedAt:number; windowStart:number; windowEnd:number; departments:Department[];
  events:Observation[]; more?:number; reset?:boolean; demo?:boolean; sources:Record<string,string>;
  syncFailed?:boolean; sourceSuccess?:Record<string,number>; syncedAt?:number; warnings?:string[]; retentionDays?:number; retry?:boolean;
};
export type Totals = {
  input:number|null; output:number|null; cost:number|null; partial:boolean; allocated:boolean;
};
export type Work = Totals & {
  id:string; status:OfficeStatus; last:number; started:number|null; ended:number|null; duration:number|null;
  agentIds:string[]; threads:string[]; teamIds:string[]; activities:number; complete:number;
  research:number; resources:string[]; errors:number; warnings:number; blocked:number; progress:number|null;
};
export type Task = Work & {
  title:string; source:string; project?:string; priority?:string; by?:string; owner?:string;
  /** The root T3 thread for this task and its deep link, when the source retained one. */
  thread?:string; link?:string;
  /** The original ask, the WhatsApp chat it came from and whether that chat is a group. */
  request?:string; chat?:string; chatType?:'group'|'direct';
  outcome?:string; suggested:string[]; parentTask?:string; events:Observation[];
  contributions:Contribution[]; dependencies:Relation[];
};
export type Contribution = Work & {
  dependencies:string[]; delay:number|null; response:number|null;
};
export type Employee = Work & {
  name:string; teamId:string; activity:OfficeActivity; taskId:string; thread?:string; parentThread?:string;
  link?:string; helper?:boolean; operation:string; provider?:string; model?:string;
};
export type DepartmentRow = Department & Totals & {
  taskIds:string[]; agentIds:string[]; active:number; running:number; blocked:number; failed:number;
  complete:number; research:number; activities:number; last:number; average:number|null; response:number|null;
  delay:number|null; status:OfficeStatus; progress:number|null;
};
export type Relation = OfficeEdge & { event:Observation; taskId:string; delay?:number; active:boolean; reason:string };
export type Projection = {
  departments:DepartmentRow[]; tasks:Task[]; employees:Employee[]; edges:Relation[]; events:Observation[];
  operations:Observation[]; clock:number;
};
export const terminal = (s:OfficeStatus) => ['completed','failed','cancelled'].includes(s);
export const active = (s:OfficeStatus) => ['running','waiting','blocked','queued'].includes(s);
export const blocked = (s:OfficeStatus) => s==='blocked' || s==='waiting';
export const distinct = <T,>(values:T[]): T[] => Array.from(new Set(values.filter(Boolean)));
export const total = (values:(number|undefined|null)[]) => {
  const nums=values.filter((v):v is number=>Number.isFinite(v));
  return nums.length?nums.reduce((sum,x)=>sum+x,0):null;
};
export const average = (values:(number|undefined|null)[]) => {
  const nums=values.filter((v):v is number=>Number.isFinite(v));
  return nums.length?(total(nums) as number)/nums.length:null;
};
export function group<T>(rows:T[], key:(row:T)=>string) {
  const out=new Map<string,T[]>();
  for(const row of rows){const k=key(row); if(!out.has(k)) out.set(k,[]); out.get(k)!.push(row)}
  return out;
}
export const compareEvents = (a:Observation,b:Observation)=>a.at-b.at || a.id-b.id;
export const commandWarning = (e:Observation) => e.status==='completed' && e.exitCode!=null && e.exitCode!==0;
export const successful = (e:Observation) => e.status==='completed' && !commandWarning(e) && !e.error;
export const isActivity = (e:Observation) => !['run','usage','correction','request'].includes(e.kind);
export const tokens = (work:Totals) => total([work.input,work.output]);
export const resourceKey = (e:Observation) => e.resource || e.website || '';
export const latest = <T,>(list:T[])=>list[list.length-1];
const statusOrder:OfficeStatus[]=['blocked','waiting','running','queued','failed','completed','cancelled','unknown','idle'];
const combined = (states:OfficeStatus[]) => statusOrder.find(s=>states.includes(s)) || 'idle';
const byLast = <T extends {last:number}>(a:T,b:T)=> b.last-a.last;
const observationTeam = (e?:Observation)=>e?.teams?.[0] || '';
const personTeam = (rows:Observation[])=>observationTeam(latest(rows.filter(e=>e.teams.length && isActivity(e)))) || observationTeam(latest(rows.filter(e=>e.teams.length)));
const isRun = (e:Observation)=>e.kind==='run' && e.root!==false;

/** Apply only corrections in the visible prefix and keep exactly one state per operation.
 * Manual changes never overwrite the original source observations. */
export function resolveEvents(raw:Observation[]) {
  const fixes=new Map<string,Observation>();
  for(const e of raw) if(e.corrects) {
    const k=e.taskId+'|'+e.corrects;
    if(e.teams.length) fixes.set(k,e); else fixes.delete(k);
  }
  return raw.map(e=>{
    const fix=fixes.get(e.taskId+'|'+e.record);
    if(!fix || e.corrects) return e;
    return {...e,teams:fix.teams,method:'manual',confidence:1,evidence:['Administrator correction']};
  });
}
export function currentOperations(rows:Observation[]) {
  const ops=new Map<string,Observation>();
  for(const e of rows) if(!e.corrects) ops.set(e.taskId+'|'+e.record,e);
  return [...ops.values()].sort(compareEvents);
}
export function usage(ops:Observation[], team?:string):Totals {
  const metered=ops.filter(e=>e.input!=null || e.output!=null || e.cost!=null);
  const sum=(key:'input'|'output'|'cost')=>total(metered.map(e=>{
    if(e[key]==null) return null;
    if(!team || e.teams.length<2) return e[key];
    const index=e.teams.indexOf(team);
    if(index<0) return null;
    const value=e[key] as number;
    if(key==='cost') return value/e.teams.length;
    return Math.floor(value/e.teams.length)+(index<value%e.teams.length?1:0);
  }));
  return {
    input:sum('input'),output:sum('output'),cost:sum('cost'),
    partial:metered.some(e=>/partial|estimate/i.test(e.usageBasis||'') || e.input==null || e.output==null),
    allocated:!!team && metered.some(e=>e.teams.length>1 || e.method!=='recorded'),
  };
}
// Union overlapping observed intervals. Parallel people must not inflate elapsed time.
export function intervalUnion(rows:Observation[], clock:number) {
  const ranges=rows.filter(e=>e.started!=null && (e.ended!=null || active(e.status)))
    .map(e=>[e.started!,Math.min(clock,e.ended??clock)]).filter(([a,b])=>b>=a).sort((a,b)=>a[0]-b[0]);
  if(!ranges.length)return null;
  let amount=0,end=0;
  for(const [from,to] of ranges){amount+=Math.max(0,to-Math.max(end,from));end=Math.max(end,to)}
  return amount;
}
function summarize(id:string, rows:Observation[], ops:Observation[], clock:number, status:OfficeStatus, team?:string):Work {
  const actions=ops.filter(isActivity);
  const last=latest(rows)?.at || 0;
  const started=rows[0]?.started ?? rows[0]?.at ?? null;
  const ended=terminal(status)?latest(ops.filter(e=>e.ended!=null))?.ended??null:null;
  const progress=latest(ops.filter(e=>e.progress!=null))?.progress ?? (status==='completed'?100:null);
  return {
    id,status,started,ended,last,duration:intervalUnion(ops,clock),progress,
    agentIds:distinct(rows.map(e=>e.agentId)),threads:distinct(rows.map(e=>e.thread)),
    teamIds:distinct(rows.flatMap(e=>e.teams)),activities:actions.length,
    complete:actions.filter(successful).length,warnings:actions.filter(commandWarning).length,
    research:actions.filter(e=>e.research).length,resources:distinct(actions.map(resourceKey)),
    errors:actions.filter(e=>e.status==='failed' || e.error).length,
    blocked:actions.filter(e=>blocked(e.status)).length,...usage(ops,team),
  };
}
function activityOf(e:Observation, status:OfficeStatus, team:string):OfficeActivity {
  if(blocked(status) || status==='queued')return 'waiting';
  if(status!=='running')return 'idle';
  if(e.kind==='run')return 'working';
  if(e.kind==='think')return 'thinking';
  if(e.kind==='delegation')return 'delegating';
  if(e.relationship==='collaboration')return 'collaborating';
  if(e.research || e.kind==='web')return 'researching';
  if(/deploy|rollout/i.test(e.summary))return 'deploying';
  return ({qa:'testing',research:'researching',documentation:'documenting',development:'coding',
    network:'investigating',database:'investigating',security:'investigating',cloud:'investigating',
    devops:'investigating'} as Record<string,OfficeActivity>)[team] || 'working';
}
function employee(id:string, rows:Observation[], clock:number, taskStatus:OfficeStatus):Employee {
  const ops=currentOperations(rows);
  const live=ops.filter(e=>active(e.status) && e.kind!=='usage');
  const run=latest(ops.filter(e=>e.kind==='run'));
  const work=latest(live.filter(e=>blocked(e.status))) || latest(live.filter(isActivity)) || latest(live) || latest(ops.filter(isActivity)) || run || latest(ops);
  const status=run && terminal(run.status)?run.status:
    terminal(taskStatus) && live.length? 'unknown':combined(live.map(e=>e.status))!=='idle'?combined(live.map(e=>e.status)):work.status;
  const teamId=personTeam(live.filter(isActivity)) || personTeam(rows) || 'command';
  const value=(key:keyof Observation)=>latest(rows.filter(e=>e[key]))?.[key] as string|undefined;
  return {...summarize(id,rows,ops,clock,status),name:value('agent')||'Agent',teamId,
    activity:activityOf(work,status,teamId),operation:work.summary,taskId:work.taskId,
    thread:value('thread'),parentThread:value('parentThread'),link:value('link'),helper:rows.some(e=>e.helper),
    provider:value('provider'),model:value('model')};
}

function relationships(rows:Observation[],ops:Observation[],clock:number,taskStatus:OfficeStatus) {
  const edges:Relation[]=[];
  const first=new Set<string>();
  const resources=new Map<string,Observation>();
  // Only an unambiguous participant in this task may stand in for a team-only endpoint.
  const sole=new Map<string,string|null>();
  const lastWork=new Map<string,Observation>();
  for(const op of ops)if(isActivity(op))for(const id of op.teams){
    lastWork.set(id,op);
    if(op.agentId)sole.set(id,!sole.has(id)||sole.get(id)===op.agentId?op.agentId:null);
  }
  const initialTeam=new Map<string,Observation>();
  const states=new Map(ops.map(e=>[e.record,e]));
  for(const e of rows)if(e.thread && e.teams.length && !initialTeam.has(e.thread) && isActivity(e))initialTeam.set(e.thread,e);
  function push(e:Observation,from:string,to:string,kind:OfficeLink,reason:string,inferred:boolean,once=false,at=e.at,
    source?:Observation,target?:Observation){
    const participant=(id:string,explicit?:Observation)=>{
      if(id==='command')return undefined;
      if(explicit)return explicit.agentId;
      if(e.teams.includes(id))return e.agentId;
      return sole.get(id)||undefined;
    };
    const fromAgent=participant(from,source);
    const toAgent=kind==='dependency' && e.dependencyTask && e.dependencyTask!==e.taskId
      ?undefined:participant(to,target);
    if(!from || !to || from===to)return;
    const key=[from,to,kind].join('|');
    const pair=JSON.stringify([key,fromAgent,toAgent]);
    if(once && first.has(pair))return;
    first.add(pair);
    const state=states.get(e.record) || e;
    const delay=kind==='dependency' && (state.ended!=null || !terminal(taskStatus)) ? intervalUnion([state],clock):null;
    const live=!terminal(taskStatus) && active(state.status);
    edges.push({id:e.taskId+':'+e.id+':'+key,taskId:e.taskId,event:e,from,to,fromAgent,toAgent,kind,label:reason+(inferred?' · inferred':''),
      reason,inferred,dim:false,active:live || (kind==='handoff' && at<=clock && clock-at<5000),count:1,at,
      ...(delay==null?{}:{delay})});
  }
  for(const e of rows){
    if(e.corrects || e.kind==='usage') continue;
    const team=observationTeam(e);
    if(e.dependencyTeam && (blocked(e.status)||e.event==='dependency')) {
      const key='wait|'+e.record+'|'+e.dependencyTeam;
      if(!first.has(key)){
        first.add(key);
        push(e,team,e.dependencyTeam,'dependency','Waiting on department',e.method!=='recorded');
      }
    }
    if(e.childThread && initialTeam.has(e.childThread)) {
      const firstWork=initialTeam.get(e.childThread)!;
      const to=firstWork.teams[0];
      const inferred=!e.fromTeam || firstWork.method!=='recorded';
      const at=Math.max(e.at,firstWork.at);
      if(e.status==='completed') push(e,to,e.fromTeam||'command','handoff','Child delivered a result',inferred,false,at,firstWork,e);
      else if(!terminal(e.status))push(e,e.fromTeam||'command',to,'assignment','Child thread delegated',inferred,false,at,e,firstWork);
    }
    for(const to of e.teams) {
      if(e.event==='approval')push(e,e.fromTeam||'command',to,'approval','Approval requested',!e.fromTeam||e.method!=='recorded',true);
      else if(e.relationship==='collaboration')push(e,e.fromTeam,to,'collaboration','Collaboration',e.method!=='recorded');
      else if(e.event==='handoff' && e.fromTeam)push(e,e.fromTeam,to,'handoff','Handoff',e.method!=='recorded');
      else if(e.event==='delegation' && e.fromTeam)push(e,e.fromTeam,to,'assignment','Assignment',e.method!=='recorded');
      else if(e.status==='failed')push(e,to,'command','failure','Operation failed',true,true);
      else if(e.research)push(e,e.fromTeam||'command',to,'research','Research activity',!e.fromTeam||e.method!=='recorded',true);
      else if(isActivity(e) && to!=='command')push(e,'command',to,'assignment','Department inferred from activity',true,true);
    }
    // Co-use is a separate undirected observation, never a dependency.
    const resource=resourceKey(e);
    const identified=!!e.website || /^[a-z0-9][a-z0-9._-]*\.[a-z0-9]{1,10}$/i.test(resource) ||
      (e.method==='recorded' && !['shell','tool','knowledge','search'].includes(e.resourceType||''));
    if(team && identified && resource && !/withheld|hidden|private|unknown|redacted|^web search$|^repository$|^workspace$|^file$|^shell$|^web endpoint$|^tool$|^mcp tool$|^\.\w+ file$/i.test(resource)){
      const other=resources.get(resource);
      if(other && observationTeam(other)!==team)push(e,observationTeam(other),team,'shared','Shared resource label · '+resource,true,true,e.at,other,e);
      else resources.set(resource,e);
    }
  }
  // A recorded task completion is the earliest point at which a return can be inferred.
  const finish=latest(ops.filter(e=>isRun(e) && e.status==='completed'));
  if(finish && taskStatus==='completed')for(const [id,work] of lastWork){
    push(finish,id,'command','handoff','Task completed · return to coordinator',true,true,finish.at,work);
  }
  return edges;
}
function task(id:string,rows:Observation[],clock:number){
  const ops=currentOperations(rows);
  const run=latest(ops.filter(isRun));
  const actions=ops.filter(isActivity);
  const pending=actions.filter(e=>blocked(e.status));
  const status=run && terminal(run.status)?run.status:
    pending.length?combined(pending.map(e=>e.status)):run?.status || 'unknown';
  const work=summarize(id,rows,ops,clock,status);
  const began=rows.find(isRun)?.started ?? rows.find(isRun)?.at ?? work.started;
  const ended=terminal(status)?run?.ended??run?.at??null:null;
  const threads=group(rows.filter(e=>e.agentId),e=>e.agentId);
  const asOf=ended??clock;
  const employees=Array.from(threads,([key,recs])=>employee(key,recs,asOf,status));
  const edges=relationships(rows,ops,clock,status);
  const contributions:Contribution[]=work.teamIds.map(team=>{
    const events=rows.filter(e=>e.teams.includes(team));
    const operations=ops.filter(e=>e.teams.includes(team));
    const real=operations.filter(isActivity);
    const current=real.filter(e=>active(e.status));
    const s=terminal(status)&&current.length?'unknown':current.length?combined(current.map(e=>e.status)):
      latest(real)?.status || latest(operations)?.status || 'unknown';
    const dependencies=edges.filter(edge=>edge.from===team && edge.kind==='dependency');
    const start=events.find(isActivity);
    return {...summarize(team,events,operations,asOf,s,team),
      dependencies:distinct(dependencies.map(e=>e.to)),delay:total(dependencies.map(e=>e.delay)),
      response:began && start && start.at>=began?start.at-began:null};
  });
  const value=(key:keyof Observation)=>latest(rows.filter(e=>e[key]))?.[key] as string|undefined;
  const request=rows.find(e=>e.request)?.request;
  const chatRow=rows.find(e=>e.chat);
  // The thread a reader should open first: the root run's own thread, else the earliest retained one.
  const mainThread=rows.find(e=>isRun(e) && e.thread) || rows.find(e=>e.thread);
  const summary:Task={
    ...work,started:began,ended,duration:began && (ended||active(status))?Math.max(0,(ended||clock)-began):null,
    title:rows.find(e=>isRun(e) && e.threadTitle)?.threadTitle || request
      || rows.find(e=>isRun(e) && e.title?.includes(' · '))?.title || run?.title || rows.find(e=>e.title)?.title || 'Recorded request',
    source:run?.source || rows[0].source,project:value('projectName') || value('project'),priority:value('priority'),
    thread:mainThread?.thread,link:mainThread?.link,
    request,chat:chatRow?.chat,chatType:chatRow?.chatType,
    by:rows.find(e=>e.by)?.by,parentTask:value('parentTask'),
    owner:latest(rows.filter(e=>e.to))?.to || run?.agent || rows.find(e=>e.agent)?.agent,
    outcome:terminal(status)?run?.result || run?.error || latest(rows.filter(e=>e.kind==='result' && e.root!==false))?.result:undefined,
    progress:status==='completed'?100:run?.progress??latest(ops.filter(e=>e.kind==='plan' && e.progress!=null))?.progress??null,
    suggested:distinct(rows.flatMap(e=>e.suggested || [])).filter(t=>!work.teamIds.includes(t)),
    contributions,dependencies:edges.filter(e=>e.kind==='dependency'),events:rows,
  };
  return {summary,employees,edges,ops};
}

function uniqueUsage(rows:Observation[]){
  const meters=new Set(rows.filter(e=>e.usageBasis==='bridge_meter' && (e.input!=null || e.output!=null)).map(e=>e.taskId));
  return rows.filter(e=>!(meters.has(e.taskId) && (e.usageBasis==='provider_turn'||e.usageBasis==='partial_turn') && !e.parentThread));
}
function attributeUsage(rows:Observation[]) {
  // Assign only from preceding work on the same task and agent, never from later contacts.
  const seen=new Map<string,string[]>();
  return rows.map(e=>{
    const key=e.taskId+'|'+e.agentId;
    if(e.agentId && isActivity(e) && e.teams.length) seen.set(key,e.teams);
    if(e.kind!=='usage' || e.teams.length || !e.agentId || !seen.has(key))return e;
    return {...e,teams:seen.get(key)!,method:'allocation',evidence:['Previous recorded operation by this agent']};
  });
}
/** This is the only projection used by 2D, 3D, analytics, replay and the three exports.
 * Callers give it a sorted prefix. No live thread lookup or current-state fallback. */
type CachedTask={input:Observation[];resolved:Observation[];data:ReturnType<typeof task>;clock:number};
export function createOfficeProjector(){
  // Keep a single previous frame. Rollups of unchanged closed tasks do not
  // depend on the live clock after the short handoff indicator expires.
  const cache=new Map<string,CachedTask>();
  return (prefix:Observation[],catalog:Department[],clock:number)=>projectOffice(prefix,catalog,clock,cache);
}
export function projectOffice(prefix:Observation[],catalog:Department[],clock:number,cache?:Map<string,CachedTask>):Projection {
  const groups=group(prefix.filter(e=>e.at<=clock),e=>e.taskId);
  if(cache)for(const key of cache.keys())if(!groups.has(key))cache.delete(key);
  const resolved:Observation[]=[];
  const all=Array.from(groups,([id,input])=>{
    const previous=cache?.get(id);
    if(previous && terminal(previous.data.summary.status) && previous.clock<=clock &&
       previous.clock-previous.data.summary.last>=5000 &&
       input.length===previous.input.length && input.every((e,i)=>e===previous.input[i])){
      for(const e of previous.resolved)resolved.push(e);
      return previous.data;
    }
    const visible=attributeUsage(uniqueUsage(resolveEvents(input)));
    for(const e of visible)resolved.push(e);
    const events=visible.filter(e=>!e.corrects);
    // A partial page containing only a correction cannot invent an employee or task.
    if(!events.length)return null;
    const data=task(id,events,clock);
    cache?.set(id,{input,resolved:visible,data,clock});
    return data;
  }).filter((data):data is ReturnType<typeof task>=>!!data);
  resolved.sort(compareEvents);
  const tasks=all.map(t=>t.summary).sort(byLast);
  const employees=all.flatMap(t=>t.employees).sort(byLast);
  const operations=all.flatMap(t=>t.ops).sort(compareEvents);
  const edges=all.flatMap(t=>t.edges).sort((a,b)=>b.at-a.at);
  const departments=catalog.map(d=>{
    const work=tasks.flatMap(t=>t.contributions.filter(c=>c.id===d.id));
    const matches=tasks.filter(t=>t.teamIds.includes(d.id));
    const ops=operations.filter(e=>e.teams.includes(d.id));
    const people=employees.filter(a=>a.teamIds.includes(d.id));
    const running=work.filter(t=>active(t.status));
    const progress=average((running.length?running:work).map(t=>t.progress));
    return {...d,...usage(ops,d.id),taskIds:matches.map(t=>t.id),agentIds:distinct(people.map(a=>a.id)),
      active:distinct(people.filter(a=>a.teamId===d.id && active(a.status)).map(a=>a.id)).length,
      running:work.filter(t=>t.status==='running' || t.status==='queued').length,blocked:work.filter(t=>blocked(t.status)).length,
      failed:work.filter(t=>t.status==='failed').length,complete:work.filter(t=>t.status==='completed').length,
      research:ops.filter(e=>e.research).length,activities:ops.filter(isActivity).length,
      last:latest(ops)?.at || 0,average:average(work.filter(c=>c.status==='completed').map(c=>c.duration)),
      response:average(work.map(c=>c.response)),delay:total(work.map(c=>c.delay)),
      status:combined((running.length?running:work.slice(0,1)).map(t=>t.status)),progress};
  });
  return {tasks,departments,employees,edges,events:resolved,operations,clock};
}
/** Longest *recorded* chain of waits, computed on a DAG. Cycles are flagged, not ranked. */
export function dependencyPath(edges:Relation[]) {
  const byNode=group(edges.filter(e=>e.kind==='dependency'),e=>e.from);
  const cycle=new Set<string>(), stack=new Set<string>();
  const memo = new Map<string,{delay:number;path:Relation[]}>();
  function visit(id:string):{delay:number;path:Relation[]} {
    const cached=memo.get(id);if(cached)return cached;
    if(stack.has(id)){
      const ancestors=Array.from(stack);
      for(const node of ancestors.slice(ancestors.indexOf(id)))cycle.add(node);
      return {delay:0,path:[]};
    }
    stack.add(id);
    let best:{delay:number;path:Relation[]}={delay:0,path:[]};
    for(const edge of byNode.get(id)||[]){
      const next=visit(edge.to);
      const delay=(edge.delay||0)+next.delay;
      if(!best.path.length || delay>best.delay)best={delay,path:[edge,...next.path]};
    }
    stack.delete(id);memo.set(id,best);return best;
  }
  const longest=Array.from(byNode.keys(),visit).sort((a,b)=>b.delay-a.delay)[0];
  return {cycle:Array.from(cycle),path:cycle.size?[]:longest?.path||[],delay:cycle.size?null:total(longest?.path.map(e=>e.delay)||[])};
}
/** The longest wait chain of each task. Tasks are never chained together. */
export function criticalPaths(edges:Relation[]) {
  return Array.from(group(edges.filter(e=>e.kind==='dependency'),e=>e.taskId),([taskId,list])=>({taskId,...dependencyPath(list)}))
    .filter(x=>x.path.length || x.cycle.length).sort((a,b)=>(b.delay??-1)-(a.delay??-1) || b.path.length-a.path.length);
}
export type Selection={ task:string; team:string; agent:string; edge:string; seat?:string };
export const blank:Selection={task:'',team:'',agent:'',edge:''};
export type Filters={ active:boolean; blocked:boolean; hideIdle:boolean; project:string; source:string; status:string; team:string };
export const noFilters:Filters={active:false,blocked:false,hideIdle:false,project:'',source:'',status:'',team:''};
export function matchesTask(t:Task, filters:Filters, q='') {
  return (!filters.project||t.project===filters.project) && (!filters.source||t.source===filters.source)
    && (!filters.status||t.status===filters.status) && (!filters.team||t.teamIds.includes(filters.team))
    && (!filters.active||active(t.status)||t.contributions.some(c=>active(c.status))) && (!filters.blocked||blocked(t.status)||t.contributions.some(c=>blocked(c.status)))
    && (!q || [t.id,t.title,t.request,t.chat,t.project,t.priority,t.status,t.source,...t.teamIds,...t.agentIds,...t.threads]
      .join(' ').toLowerCase().includes(q.toLowerCase()));
}
export function scene(p:Projection,sel:Selection,filters:Filters) {
  const focused=p.tasks.find(t=>t.id===sel.task);
  const agent=p.employees.find(a=>a.id===sel.agent && (!focused || a.taskId===sel.task));
  const chosen=p.edges.find(e=>e.id===sel.edge);
  const teamIds=chosen?[chosen.from,chosen.to]:agent?agent.teamIds:sel.team?[sel.team]:focused?.teamIds;
  // Task focus: number the departments in the order the task first reached them.
  const steps=new Map(focused?focused.contributions.filter(c=>c.id!=='command').sort((a,b)=>(a.started??Infinity)-(b.started??Infinity)||a.id.localeCompare(b.id))
    .map((c,i)=>[c.id,{step:i+1,stepStatus:c.status}] as const):[]);
  const hideTeam=(d:DepartmentRow)=>(filters.active && !d.active && !d.running) || (filters.blocked && !d.blocked)
    || (!!filters.team && d.id!==filters.team);
  let extra=0;
  const teams:OfficeTeam[]=p.departments.map(d=>({
    id:d.id,name:d.name,short:d.short,color:d.color,...floorLocation(d.id,isExtraTeam(d.id)?extra++:0),active:d.active,
    total:d.agentIds.length,tasks:d.taskIds.length,blocked:d.blocked,status:d.status,progress:d.progress,
    dim:d.id!=='command' && (!!teamIds && !teamIds.includes(d.id) || hideTeam(d)),
    ...steps.get(d.id),
  }));
  const hidden=new Set(p.departments.filter(hideTeam).map(d=>d.id));
  const rooms=new Map(teams.map(t=>[t.id,t]));
  const agents:OfficeAgent[]=[];
  const occupied=new Set<string>();
  const idle=new Map<string,OfficeAgent[]>();
  const target=sel.team || filters.team;
  // With a task in focus, its workers also sit at every department they worked in for it,
  // so the task's connections end at a person instead of disappearing.
  const tour=!!focused && !chosen && !target;
  const byPerson=group(p.employees,a=>a.id);
  const work=group(p.operations.filter(e=>e.agentId && isActivity(e)),e=>e.agentId!);
  for(const [id,records] of byPerson){
    const inspected=records.find(a=>a.taskId===sel.task);
    const current=inspected || records.find(a=>active(a.status));
    const endpoint=chosen && (chosen.fromAgent===id?chosen.from:chosen.toAgent===id?chosen.to:'');
    const choices=new Map<string,OfficeAgent>();
    const add=(a:Employee,teamId:string,status=a.status)=>{
      const room=rooms.get(teamId);
      if(!room || hidden.has(teamId) || choices.has(teamId) || filters.hideIdle && !active(status))return;
      choices.set(teamId,{id,name:a.name,teamId,status,activity:active(status)?a.activity:'idle',taskId:a.taskId,
        endpoint:endpoint===teamId,dim:!!(sel.agent && id!==sel.agent || focused && a.taskId!==sel.task || room.dim)});
    };
    const live=!!current && active(current.status);
    // Do not relocate a live worker to fill a historical vacancy.
    if(live)add(current,current.teamId);
    if(!live || tour && inspected){
      const byTask=new Map(records.map(a=>[a.taskId,a]));
      const history=work.get(id)||[];
      if(inspected && !endpoint && !target)add(inspected,inspected.teamId);
      for(let i=history.length-1;i>=0;i--){
        const op=history[i],a=byTask.get(op.taskId);
        if(!a || inspected && a!==inspected)continue;
        for(const team of op.teams)add(a,team,a.teamId===team?a.status:active(op.status)?'unknown':op.status);
      }
      for(const a of inspected?[inspected]:records)add(a,a.teamId);
    }
    const preferred=endpoint || (id===sel.agent && sel.seat) || target;
    const pinned=choices.get(preferred) || choices.values().next().value;
    if(!pinned)continue;
    if(current || choices.has(preferred) || choices.size===1){
      agents.push(pinned);
      occupied.add(pinned.teamId);
      if(tour && inspected)for(const seat of choices.values()){
        if(seat===pinned || seat.teamId==='command')continue;
        const status=steps.get(seat.teamId)?.stepStatus||seat.status;
        agents.push({...seat,id:id+'~'+seat.teamId,person:id,status,activity:active(status)?seat.activity:'idle'});
        occupied.add(seat.teamId);
      }
    }else idle.set(id,[...choices.values()]);
  }
  // Match idle contributors to uncovered departments, preferring recent work.
  // An alternate is only used if it frees a room for another real contributor.
  const assigned=new Map<string,OfficeAgent>();
  function place(id:string,visited:Set<string>):boolean{
    const options=idle.get(id)!;
    for(const a of options){
      if(!occupied.has(a.teamId) && !assigned.has(a.teamId)){
        assigned.set(a.teamId,a);
        return true;
      }
    }
    for(const a of options){
      const other=assigned.get(a.teamId);
      if(!other || visited.has(a.teamId))continue;
      visited.add(a.teamId);
      if(place(other.id,visited)){
        assigned.set(a.teamId,a);
        return true;
      }
    }
    return false;
  }
  for(const [id,options] of idle)if(!place(id,new Set()))agents.push(options[0]);
  agents.push(...assigned.values());
  // Separate participants even when a department pair and event kind repeat.
  const critical=new Set(criticalPaths(p.edges).flatMap(x=>x.path.map(e=>e.id)));
  const grouped=new Map<string,OfficeEdge>();
  const desks=new Map(agents.filter(a=>a.person).map(a=>[JSON.stringify([a.teamId,a.person]),a.id]));
  const desk=(team:string,id?:string)=>id && desks.get(JSON.stringify([team,id])) || id;
  for(const source of p.edges){
    const edge=focused && source.taskId===focused.id && desks.size
      ?{...source,fromAgent:desk(source.from,source.fromAgent),toAgent:desk(source.to,source.toAgent)}:source;
    if(hidden.has(edge.from) && hidden.has(edge.to))continue;
    const dim=!!(chosen && chosen.id!==edge.id || focused && focused.id!==edge.taskId || sel.team && edge.from!==sel.team && edge.to!==sel.team ||
      agent && (edge.taskId!==agent.taskId || source.fromAgent!==agent.id && source.toAgent!==agent.id));
    const key=JSON.stringify([edge.from,edge.to,edge.kind,edge.fromAgent,edge.toAgent]);
    const old=grouped.get(key);
    const marked=critical.has(edge.id) && !dim;
    if(old && marked)old.critical=true;
    if(old && (!old.dim || dim)){
      if(old.dim===dim){
        // If an older representative is still active, don't hide it behind
        // a newer terminal observation from a different task.
        if(!chosen && edge.active && !old.active)grouped.set(key,{...edge,dim,count:old.count+1,critical:old.critical||marked});
        else old.count++;
      }
      continue;
    }
    grouped.set(key,{...edge,dim,critical:marked});
  }
  for(const t of teams)if(t.step)t.unstaffed=!agents.some(a=>a.teamId===t.id && a.taskId===focused?.id);
  const names=new Map(agents.map(a=>[a.id,a.name]));
  const describe=(team:string,id?:string)=>team==='command'?'DnyanAI':names.get(id)||'Department only';
  for(const edge of grouped.values()){
    edge.participants=describe(edge.from,edge.fromAgent)+(edge.kind==='shared'?' ↔ ':' → ')+describe(edge.to,edge.toAgent);
  }
  return {teams,agents,edges:Array.from(grouped.values())};
}

/** Where a task came from, e.g. "WhatsApp · Ops group" or just "T3". */
export const origin=(t:Pick<Task,'source'|'chat'>)=>t.chat?`${t.source} · ${t.chat}`:t.source;

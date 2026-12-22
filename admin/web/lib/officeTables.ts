import { active, blocked, group, commandWarning, type Projection, type Selection, tokens } from './office';

export type TableKind='teams'|'tasks'|'agents';
export type Queue='waiting'|'failed'|'warnings'|'unassigned'|'unmetered'|'';
export const queues:Record<Exclude<Queue,''>,string>={
  waiting:'Waiting or blocked',failed:'Failed tasks',warnings:'Exit warnings',
  unassigned:'No department',unmetered:'No recorded tokens',
};
export type TableState={search:string;page:number;size:number;sort:string;desc:boolean;wide:boolean;queue:Queue};
export const initialTable:TableState={search:'',page:0,size:20,sort:'',desc:false,wide:false,queue:''};
export function scopedRows(kind:TableKind,p:Projection,hideIdle:boolean,queue:Queue=''){
  if(kind==='agents' && hideIdle)return tableRows(kind,{...p,employees:p.employees.filter(a=>active(a.status))});
  if(kind!=='tasks'||!queue)return tableRows(kind,p);
  const tasks=p.tasks.filter(t=>{
    switch(queue){
      case 'waiting':return blocked(t.status);
      case 'failed':return t.status==='failed';
      case 'warnings':return t.warnings>0;
      case 'unassigned':return !t.teamIds.length;
      case 'unmetered':return tokens(t)==null;
    }
  });
  return tableRows(kind,{...p,tasks});
}
type Cell=string|number|null;
/** `links` holds a URL for a cell that should open somewhere, keyed by its column name. */
export type TableRow={id:string; keywords?:string[]; select:Partial<Selection>; cells:Record<string,Cell>; links?:Record<string,string>};
export const linkColumn='T3 thread';
export function tableRows(kind:TableKind,p:Projection):TableRow[] {
  const warnings=group(p.operations.filter(commandWarning),e=>e.taskId);
  const warningCodes=(task:string,agent?:string)=>warnings.get(task)?.filter(e=>!agent||agent===e.agentId)
    .map(e=>e.exitCode).join(', ')||null;
  const teams=(ids:string[])=>ids.map(id=>p.departments.find(d=>d.id===id)?.short || id).join(', ') || null;
  if(kind==='tasks')return p.tasks.map(t=>({
    id:t.id, keywords:[...t.teamIds,...t.agentIds], select:{task:t.id},
    links:t.link?{[linkColumn]:t.link}:undefined, cells:{
      'Task':t.title, 'Project':t.project??null, 'Source':t.source, 'WhatsApp chat':t.chat??null,
      'Status':t.status, [linkColumn]:t.thread??null, 'Task ID':t.id, 'Departments':teams(t.teamIds), 'Agents':t.agentIds.length,
      'Threads':t.threads.length,'Request':t.request??null,'Priority':t.priority??null,
      'Assigned by':t.by??null, 'Current owner':t.owner??null, 'Progress (%)':t.progress,
      'Start time':t.started, 'Completion time':t.ended,'Duration (ms)':t.duration,'Errors':t.errors,'Exit warnings':t.warnings,'Warning exit codes':warningCodes(t.id),
      'Research':t.research,'Tokens':tokens(t),'Est. cost (USD)':t.cost,'Final outcome':t.outcome??null,
      'Thread IDs':t.threads.join(', ')||null,
    }
  }));
  if(kind==='teams')return p.departments.map(d=>({
    id:d.id,keywords:[d.id,d.short],select:{team:d.id},cells:{
      'Department':d.name,'Status':d.status,'Active agents':d.active,'Total agents':d.agentIds.length,
      'Assigned tasks':d.taskIds.length,'Completed':d.complete,'Running':d.running,'Blocked / waiting':d.blocked,
      'Failed':d.failed,'Exit warnings':p.operations.filter(e=>e.teams.includes(d.id)&&commandWarning(e)).length,'Research':d.research,'Tokens':tokens(d),'Est. cost (USD)':d.cost,
      'Avg. completion (ms)':d.average,'Avg. response (ms)':d.response,'Last activity':d.last||null,'Coordinator':d.lead??null,
      'Attribution':d.allocated?'Estimated split':tokens(d)==null?null:'Recorded',
    }
  }));
  return p.employees.map(a=>({
    id:a.id+'|'+a.taskId,keywords:[a.id,...a.teamIds],select:{task:a.taskId,agent:a.id},
    links:a.link?{[linkColumn]:a.link}:undefined,cells:{
      'Agent':a.name,'Status':a.status,'Departments':teams(a.teamIds),'Task ID':a.taskId,'Current operation':a.operation,
      [linkColumn]:a.thread??null,'Parent thread':a.parentThread??null,'Provider':a.provider??null,'Model':a.model??null,
      'Last activity':a.last,'Resources accessed':a.resources.join(', ')||null,'Tokens':tokens(a),
      'Input':a.input,'Output':a.output,'Est. cost (USD)':a.cost,'Duration (ms)':a.duration,
      'Exit warnings':a.warnings,'Warning exit codes':warningCodes(a.taskId,a.id),'Helper':a.helper?'Yes':'No'
    }
  }));
}
export function visibleRows(rows:TableRow[],query:string,sort:string,desc:boolean) {
  const needle=query.trim().toLowerCase();
  return rows.filter(r=>!needle || [...Object.values(r.cells),...r.keywords||[]].join(' ').toLowerCase().includes(needle)).sort((a,b)=>{
    if(!sort)return 0;
    const x=a.cells[sort],y=b.cells[sort];
    if(x==null||y==null)return Number(x==null)-Number(y==null);
    return (desc?-1:1)*(typeof x==='number' && typeof y==='number'?x-y:String(x).localeCompare(String(y),undefined,{numeric:true}));
  });
}
export function csvCell(value:Cell) {
  let cell=String(value??'').replace(/[\u0000-\u001f\u007f]/g,' ');
  if(/^[\s\uFEFF]*[=+\-@＝＋－＠]/u.test(cell))cell='\t'+cell.trimStart();
  return '"'+cell.replaceAll('"','""')+'"';
}
export const timeColumn=(k:string)=>['Start time','Completion time','Last activity'].includes(k);
export function exportRows(rows:TableRow[],format:'csv'|'json',demo=false) {
  // Every record carries the same keys, so a linked column adds its URL column for all rows or none.
  const linked=Array.from(new Set(rows.flatMap(row=>Object.keys(row.links||{}))));
  const records=rows.map(row=>Object.fromEntries([...(demo?[['Data','SIMULATED']]:[]),
    ...Object.entries(row.cells).map(([k,v])=>[k,timeColumn(k)&&typeof v==='number'?new Date(v).toISOString():v]),
    ...linked.map(k=>[k+' URL',row.links?.[k]??null])]));
  if(format==='json')return JSON.stringify(records,null,2);
  if(!records.length)return '';
  return [Object.keys(records[0]),...records.map(r=>Object.values(r))].map(r=>r.map(csvCell).join(',')).join('\r\n')+'\r\n';
}


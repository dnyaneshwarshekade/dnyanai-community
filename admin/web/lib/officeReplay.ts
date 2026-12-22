import { type Department, type Observation, type Selection, compareEvents, isActivity } from './office';

export type Recording = {
  events:Observation[]; history:Observation[]; departments:Department[]; scope:Selection; demo:boolean; index:number;
};
const key=(e:Observation)=>e.taskId+'|'+(e.corrects||e.record);
const root=(e:Observation)=>e.kind==='run' && e.root!==false;
const participant=(e:Observation,scope:Selection)=>
  (!scope.agent || e.agentId===scope.agent || e.childThread===scope.agent) &&
  (!scope.team || e.teams.includes(scope.team) || e.fromTeam===scope.team || e.dependencyTeam===scope.team);

/** The scrubber visits the subject's own events. The source observations remain
 * immutable, so a later correction cannot change an earlier replay frame. */
export function replaySource(source:Observation[],departments:Department[],scope:Selection,demo:boolean):Recording{
  const history=source.filter(e=>!scope.task || e.taskId===scope.task).sort(compareEvents);
  const events:Observation[]=[];
  const seen=new Set<string>(), work=new Set<string>();
  // Raw usage has no team. Follow the same preceding-agent rule as the projector,
  // using only corrections already observed at this cursor.
  const prior=new Map<string,Observation[]>();
  const fixes=new Map<string,string[]>();
  for(const e of history){
    let candidate=e;
    if(scope.team){
      const agent=e.taskId+'|'+e.agentId;
      if(e.corrects){
        if(e.teams.length)fixes.set(key(e),e.teams);else fixes.delete(key(e));
      }else if(e.agentId && isActivity(e)){
        const list=prior.get(agent)||[];
        list.push(e);prior.set(agent,list);
      }else if(e.agentId && e.kind==='usage' && !e.teams.length){
        const list=prior.get(agent)||[];
        for(let i=list.length-1;i>=0;i--){
          const teams=fixes.get(key(list[i]))||list[i].teams;
          if(teams.length){candidate={...e,teams};break}
        }
      }
    }
    if(participant(candidate,scope) || work.has(key(e)) || (root(e) && seen.has(e.taskId))){
      seen.add(e.taskId);
      work.add(key(e));
      events.push(e);
    }
  }
  return {history,events,departments,scope,demo,index:0};
}

/** Include the affected task's intake and the original record on a correction
 * only once a matching event has occurred. Timestamp ties use the event ID. */
export function replayFrame(r:Recording,index=r.index){
  const visible=r.events.slice(0,index+1);
  if(!r.scope.team && !r.scope.agent)return visible;
  if(!visible.length)return [];
  const cursor=visible[visible.length-1];
  const seen=new Set(visible.map(e=>e.taskId)), work=new Set(visible.map(key));
  return r.history.filter(e=>seen.has(e.taskId) && compareEvents(e,cursor)<=0 && (root(e)||work.has(key(e))));
}


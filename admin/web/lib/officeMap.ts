/** Both renderers consume the same already-filtered, cursor-specific scene.
 * Coordinates are cell centres in the X/Z plane. The command room spans two cells per axis.
 * No renderer reads a live API or infers an operational relationship from physical proximity.
 */
export type OfficeStatus = 'queued' | 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'cancelled' | 'idle' | 'unknown';
export type OfficeActivity = 'working' | 'thinking' | 'researching' | 'coding' | 'investigating' | 'waiting' | 'delegating' | 'collaborating' | 'deploying' | 'testing' | 'documenting' | 'idle';
export type OfficeLink = 'assignment' | 'collaboration' | 'research' | 'dependency' | 'failure' | 'handoff' | 'approval' | 'inactive' | 'shared';
export const linkColors: Record<OfficeLink,string> = {
  assignment:'#63acff', collaboration:'#63e5ac', research:'#bf94ff', dependency:'#ffb648',
  failure:'#ff697d', handoff:'#38dfcc', approval:'#ffdc6e', inactive:'#788ba6', shared:'#98afc6',
};
export const criticalColor='#ff6a3d';
export type OfficeTeam = {
  id:string; name:string; short:string; color:string; x:number; z:number;
  active:number; total:number; tasks:number; blocked:number; status:OfficeStatus;
  progress:number|null; dim:boolean;
  /** Set only while a task is in focus: the order it reached this department and how that part went. */
  step?:number; stepStatus?:OfficeStatus; /** No agent of the task is recorded in this department. */ unstaffed?:boolean;
};
export type OfficeAgent = {
  id:string; name:string; teamId:string; status:OfficeStatus; activity:OfficeActivity; dim:boolean; taskId:string;
  /** Keep both endpoints of an inspected connection visible in a crowded room. */
  endpoint?:boolean;
  /** An extra desk shown while a task is in focus; the employee id it belongs to. */
  person?:string;
};
/** Badge text for a department while a task is in focus, e.g. "Step 2 · done". */
export const stepWords:Partial<Record<OfficeStatus,string>>={running:'working',queued:'queued',completed:'done',waiting:'waiting',
  blocked:'blocked',failed:'failed',cancelled:'cancelled'};
export const stepText=(t:Pick<OfficeTeam,'step'|'stepStatus'|'unstaffed'>,short=false)=>
  !t.step?'':short?'#'+t.step:'Step '+t.step+(t.stepStatus && stepWords[t.stepStatus]?' · '+stepWords[t.stepStatus]:'')+(t.unstaffed?' · no agent':'');
export type OfficeEdge = {
  id:string; from:string; to:string; kind:OfficeLink; label:string; inferred:boolean;
  dim:boolean; active:boolean; count:number; at:number;
  /** Missing participants remain inspectable as department history only. */
  fromAgent?:string; toAgent?:string; participants?:string;
  /** On the longest recorded wait chain of its task. */
  critical?:boolean;
};
export type OfficeCamera = 'overview'|'isometric'|'orbit'|'department'|'employee'|'task'|'first'|'top'|'tour'|'locked';
export type OfficeAction = 'fit'|'in'|'out'|'png'|'rotate'|'team'|'reset';
export type OfficeMapProps = {
  teams:OfficeTeam[]; agents:OfficeAgent[]; edges:OfficeEdge[];
  selectedTeam:string; selectedAgent:string; selectedTask:string; selectedEdge:string;
  demo?:boolean; camera:OfficeCamera; paused:boolean; labels:boolean; connections:boolean;
  quality:'Adaptive'|'Low'|'High'; replay:boolean; clock:number;
  actionRef:{current:((action:OfficeAction)=>void)|null};
  onTeam:(id:string)=>void; onAgent:(id:string)=>void; onEdge:(id:string)=>void;
  onFallback:(reason:string)=>void; onCamera:(mode:OfficeCamera)=>void;
};
export const incidentRoom = {x:1,z:3};
const locations: Record<string,[number,number]> = {
  command:[1.5,1.5], network:[0,0], cloud:[1,0], security:[2,0], devops:[3,0],
  database:[0,1], development:[3,1], research:[0,2], qa:[3,2],
  analyst:[0,3], management:[2,3], documentation:[3,3],
};
export function floorLocation(id:string, extraIndex:number) {
  const [x,z] = locations[id] ?? [extraIndex % 4, 4 + Math.floor(extraIndex/4)];
  return {x,z};
}
export const isExtraTeam = (id:string) => !Object.hasOwn(locations,id);

import type { Department, Observation, OfficePage } from './office';

/** A fixed, clearly labelled sample incident. It is built in the browser only:
 * nothing is fetched, stored, sent or started. Every name, number and cost is invented. */
export const demoTask = 'SIM-502';
export const demoDepartments:Department[] = [
  ['command','DnyanAI Command Center','DnyanAI','#ff904e','Interpret requests, delegate work and consolidate decisions.'],
  ['network','Network Team','Network','#52c6ff','DNS, firewalls, routing and connectivity.'],
  ['cloud','Cloud Team','Cloud','#83aaff','Cloud resources, infrastructure and capacity.'],
  ['security','Security Team','Security','#ee91b3','Access review and security investigations.'],
  ['devops','DevOps Team','DevOps','#5cd5ba','Deployments, containers, logs and monitoring.'],
  ['database','Database Team','Database','#68dbde','Databases, queries, replication and backups.'],
  ['development','Development Team','Development','#849cff','Application code, APIs and fixes.'],
  ['research','Research Team','Research','#bb9aff','Documentation lookup and investigation.'],
  ['qa','QA Team','Quality','#93d47f','Testing and release verification.'],
  ['analyst','Business Analyst Team','Business analysis','#efbf72','Requirements and impact analysis.'],
  ['management','Management Team','Management','#f9b561','Priorities, approvals and communication.'],
  ['documentation','Documentation Team','Documentation','#c6a1ce','Runbooks, notes and incident reports.'],
].map(([id,name,short,color,responsibilities])=>({id,name,short,color,responsibilities}));

type Step = [minute:number, record:string, team:string, agent:string, values:Partial<Observation>];
const people:Record<string,string> = {
  coord:'Coordinator', mgr:'Incident manager', net:'Network engineer', cloud:'Cloud engineer', sre:'Site reliability engineer',
  dba:'Database administrator', dev:'API developer', qa:'Test engineer', doc:'Technical writer', res:'Researcher',
};
// Minutes after the incident opened. A step that repeats a record updates that operation.
const script:Step[] = [
  [0,'run','','coord',{kind:'run',event:'start',root:true,status:'running',title:'Production API returns 502 · simulated',summary:'Customers report 502 errors on the public API'}],
  [1,'triage','command','coord',{kind:'plan',summary:'Triage plan: network, cloud, DevOps first',status:'completed',progress:10,ended:2}],
  [2,'declare','management','mgr',{event:'approval',fromTeam:'command',summary:'P1 incident declared and approved',status:'completed',ended:4}],
  [3,'dns','network','net',{event:'delegation',fromTeam:'command',kind:'command',summary:'Check DNS and edge routing',resource:'api.example.test',status:'running'}],
  [3,'lb','cloud','cloud',{event:'delegation',fromTeam:'command',kind:'command',summary:'Check load balancer target health',resource:'Load balancer',status:'running'}],
  [4,'logs','devops','sre',{event:'delegation',fromTeam:'command',kind:'command',summary:'Read gateway and container logs',resource:'Gateway logs',status:'running'}],
  [5,'kb','research','res',{event:'delegation',fromTeam:'command',kind:'web',research:true,summary:'Look up upstream 502 causes',website:'docs.example.test',status:'running'}],
  [7,'dns','network','net',{event:'complete',kind:'command',summary:'DNS and edge routing healthy',status:'completed'}],
  [8,'health','devops','sre',{kind:'command',summary:'Health check against upstream',status:'failed',error:'HTTP 502 from upstream',ended:8}],
  [9,'kb','research','res',{event:'complete',kind:'web',research:true,summary:'Connection pool exhaustion is a known cause',status:'completed'}],
  [10,'logs','devops','sre',{event:'complete',kind:'command',summary:'Logs show database connection timeouts',status:'completed'}],
  [11,'pool','database','dba',{event:'handoff',fromTeam:'devops',kind:'command',summary:'Hand off: database timeouts',status:'completed',ended:11}],
  [11,'conn','database','dba',{event:'delegation',fromTeam:'command',kind:'query',summary:'Inspect connection pool saturation',resource:'Orders database',status:'running'}],
  [12,'lb','cloud','cloud',{event:'complete',kind:'command',summary:'Two of six targets unhealthy',status:'completed'}],
  [13,'replica','database','dba',{event:'dependency',kind:'query',dependencyTeam:'cloud',summary:'Waiting for read replica capacity',status:'waiting'}],
  [14,'scale','cloud','cloud',{kind:'command',summary:'Add read replica capacity',resource:'Orders database',status:'running'}],
  [15,'patch','development','dev',{event:'dependency',kind:'edit',dependencyTeam:'database',summary:'Pool limit fix waits on the database team',status:'waiting'}],
  [16,'notes','documentation','doc',{event:'delegation',fromTeam:'command',kind:'edit',summary:'Draft incident timeline',resource:'incident-notes.md',resourceType:'document',status:'running'}],
  [18,'pair','development','dev',{relationship:'collaboration',fromTeam:'database',kind:'edit',summary:'Agree pool and timeout values',status:'completed',ended:20}],
  [21,'scale','cloud','cloud',{event:'complete',kind:'command',summary:'Replica capacity added',status:'completed'}],
  [22,'replica','database','dba',{event:'complete',kind:'query',dependencyTeam:'cloud',summary:'Replica ready',status:'completed'}],
  [23,'conn','database','dba',{event:'complete',kind:'query',summary:'Pool limit raised from 50 to 120',status:'completed'}],
  [24,'patch','development','dev',{event:'complete',kind:'edit',dependencyTeam:'database',summary:'Pool limit fix merged',status:'completed'}],
  [25,'verify','qa','qa',{event:'dependency',fromTeam:'command',kind:'test',dependencyTeam:'development',summary:'Regression tests wait on the fix build',status:'waiting'}],
  [26,'progress','command','coord',{kind:'plan',summary:'Mitigation applied, verification pending',status:'completed',progress:70,ended:26}],
  [27,'rollout','devops','sre',{event:'delegation',fromTeam:'development',kind:'command',summary:'Deploy pool fix to production',resource:'Gateway logs',status:'running'}],
  [28,'u-sre','devops','sre',{kind:'usage',event:'usage',status:'completed',input:41200,output:3900,cost:0.31}],
  [28,'u-dba','database','dba',{kind:'usage',event:'usage',status:'completed',input:28800,output:2600,cost:0.22}],
  [28,'u-dev','development','dev',{kind:'usage',event:'usage',status:'completed',input:35100,output:6100,cost:0.29}],
  [28,'u-cloud','cloud','cloud',{kind:'usage',event:'usage',status:'completed',input:19300,output:1800,cost:0.14}],
  [28,'u-coord','command','coord',{kind:'usage',event:'usage',status:'completed',input:12400,output:2300,cost:0.11}],
];

/** Sample page for the given clock. The incident is 32 minutes old and still open. */
export function demoIncident(now:number):OfficePage {
  const start=now-32*60000;
  const at=(m:number)=>start+m*60000;
  const begun=new Map<string,number>();
  const events:Observation[]=script.map(([minute,record,team,who,values],i)=>{
    const key=record+'|'+who;
    if(!begun.has(key))begun.set(key,at(minute));
    const finished=values.status==='completed' || values.status==='failed';
    return {
      id:i+1,at:at(minute)+i,taskId:demoTask,record,event:'start',kind:'command',
      summary:'',status:'running',source:'Simulation',teams:team?[team]:[],method:'recorded',
      evidence:['Simulated scenario · not a real event'],confidence:1,
      agentId:'sim-'+who,agent:people[who]+' · simulated',thread:'sim-thread-'+who,project:'Sample project',priority:'P1',
      usageBasis:values.kind==='usage'?'simulated estimate':undefined,
      ...values,
      started:begun.get(key),
      ended:values.ended!=null?at(values.ended):finished?at(minute):undefined,
    } as Observation;
  });
  return {
    revision:1,generatedAt:now,windowStart:start-60000,windowEnd:now,departments:demoDepartments,events,
    demo:true,sources:{simulation:'sample data'},syncedAt:now,retentionDays:0,
  };
}

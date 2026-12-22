export type Build = {version:string;commit:string;branch?:string|null;builtAt?:string|null;dirty:boolean};
export const frontend:Build = JSON.parse(process.env.NEXT_PUBLIC_BUILD!);
export const releaseKey = (b:Build) => b.version + '@' + b.commit;
export const label = (b:Build) => 'v' + b.version + ' · ' + b.commit.slice(0,7);
export const repo = 'https://github.com/dnyaneshwarshekade/dnyanai-community';
export function stateOf(client:Build, server:Build|undefined, failed:boolean) {
  if(failed) return 'Backend version unavailable';
  if(!server) return 'Checking backend';
  if(client.dirty || server.dirty) return 'Uncommitted changes';
  if(releaseKey(client)!==releaseKey(server)) return 'Frontend and backend differ';
  return server.commit==='dev' ? 'Development build' : 'Builds match';
}

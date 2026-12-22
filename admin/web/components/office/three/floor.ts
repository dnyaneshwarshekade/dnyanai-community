import { incidentRoom, type OfficeAgent, type OfficeTeam } from '../../../lib/officeMap';

export type Point = {x: number; z: number};
export type Rect = Point & {w: number; d: number};
export type Seat = Point & {key: string; room: string; yaw: number; desk: Point; exit: Point; meeting: boolean};
export type Room = Point & {id: string; seats: Seat[]; glass: Rect[]; cabinets: Point[]; plants: Point[]};
export type Floor = {
  rooms: Map<string, Room>;
  bounds: Rect;
  walls: Rect[];
  grid: Grid;
};

export const W = 9.5, D = 7.5;
export const isCoordinator = (a:OfficeAgent) => a.teamId==='command' && a.name==='DnyanAI';
export const INCIDENT = '__incident__';
export const atCell = (p: Point) => ({x: (p.x - 1.5) * W, z: (p.z - 1.5) * D});
export const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.z - a.z);
export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
export const mix = (a: number, b: number, alpha: number) => a + (b - a) * alpha;

// One floor plan drives furnishings, picking, walking staff, and the visitor camera.
// Doors align with the centre aisle of each bay. Standing up slides the occupant
// sideways into the free space next to the chair, never through the chair back.
export function makeFloor(teams: OfficeTeam[]): Floor {
  const rooms = new Map<string, Room>(), walls: Rect[] = [];
  const back = Math.max(3, ...teams.map(t => t.z)) - 3;
  const bounds = {x: 0, z: D * back / 2, w: W * 4, d: D * (4 + back)};
  const box = (x: number, z: number, w: number, d: number) => {
    const r = {x, z, w, d};
    walls.push(r);
    return r;
  };

  for (const t of [...teams, {id: INCIDENT, ...incidentRoom}]) {
    const {x, z} = atCell(t);
    const room: Room = {x, z, id: t.id, seats: [], glass: [], cabinets: [], plants: []};
    const meeting = t.id === INCIDENT;
    rooms.set(t.id, room);
    const seat = (sx:number, sz:number, dx:number, dz:number) => {
      const center = {x: x + sx, z: z + sz};
      const desk = {x: center.x + dx, z: center.z + dz};
      const exit = {x: center.x + (dz && sx ? -Math.sign(sx) : dz) * .75, z: center.z - dx * .75};
      const key = t.id + '/' + room.seats.length;
      room.seats.push({...center, key, room:t.id, yaw:Math.atan2(dx, dz), desk, exit, meeting});
      if (!meeting) box(desk.x, desk.z, dx ? .84 : 1.98, dz ? .84 : 1.98);
      box(center.x - dx * .06, center.z - dz * .06, .71, .71);
    };
    const plant = (px:number, pz:number) => {
      room.plants.push({x:x+px,z:z+pz});
      box(x+px,z+pz,.7,.7);
    };
    if (t.id === 'command') {
      box(x,z,6.5,6.5);
      box(x,z-5.15,8.1,.64);
      for (const side of [-1,1]) {
        for (const row of [0,-2.5,2.5]) seat(side*5.75,row,-side,0);
        for (const sideZ of [-1,1]) {
          room.glass.push(box(x + side*8, z + sideZ*3.75, .12,4.3));
          plant(side*7.25, sideZ*5);
        }
      }
    } else {
      room.glass.push(box(x,z-3.08,8.25,.14));
      for (const side of [-1,1]) {
        for (const end of [-1,1]) room.glass.push(box(x+side*4.09,z+end*2,.12,2.2));
        if (meeting) {
          for (const row of [0,-1.75,1.75]) seat(side*2,row,-side,0);
        } else {
          // Front row looks into the room in the overview. The rear row exposes
          // the display faces, useful when reading a workstation at close range.
          for (const col of [0,-2.5,2.5]) seat(col,-side*1.25,0,-side);
        }
        if (meeting || side > 0) plant(side*3.66,2.56);
        else if (['network','database','cloud','security','devops'].includes(t.id)) {
          room.cabinets.push({x:x-3.68,z:z-1.85});
          box(x-3.68,z-1.85,.69,1.84);
        } else plant(-3.67,-2.58);
      }
      if (meeting) box(x,z,2.3,4.5);
    }
  }
  return {rooms, walls, bounds, grid:new Grid(bounds,walls)};
}

/** Six physical seats at each pod. Keep returning employees in their same seats,
 * always materialize the inspected thread and rank the overflow by current need.
 * Every overflow employee remains selectable through the inspector and table. */
export function seating(floor:Floor, agents:OfficeAgent[], selected:string, previous = new Map<string,Seat>()) {
  const priority = (a:OfficeAgent) => a.id === selected ? 100 : a.endpoint ? 90 :
    (a.dim ? 0 : 10) + (({running:6,blocked:5,failed:4,waiting:3,queued:2} as Record<string,number>)[a.status] || 0);
  const people = [...agents].sort((a,b) => priority(b)-priority(a) ||
    +previous.has(b.id) - +previous.has(a.id) || a.id.localeCompare(b.id));
  const occupants = new Map<string, OfficeAgent[]>();
  const used = new Set<string>();
  const result = new Map<string,Seat>();
  for (const agent of people) {
    if (isCoordinator(agent) || used.has(agent.id) || !floor.rooms.has(agent.teamId)) continue;
    used.add(agent.id);
    const meeting = agent.activity === 'collaborating' && agent.status === 'running' && (occupants.get(INCIDENT)?.length || 0) < 6;
    const id = meeting ? INCIDENT : agent.teamId;
    if (!occupants.has(id)) occupants.set(id,[]);
    occupants.get(id)!.push(agent);
  }
  for (const [room, list] of occupants) {
    const free = new Set(floor.rooms.get(room)!.seats);
    const visible = list.slice(0,free.size);
    for (const agent of visible) {
      const old = previous.get(agent.id);
      const same = old && Array.from(free).find(s=>s.key === old.key);
      if (same) { free.delete(same); result.set(agent.id,same); }
    }
    for (const agent of visible) {
      if (result.has(agent.id)) continue;
      const seat = free.values().next().value!;
      free.delete(seat);
      result.set(agent.id,seat);
    }
  }
  return result;
}

// A navigation grid is cheaper than a mesh bake for the orthogonal, single-level
// office. Expand all fixtures by a body radius before planning. Adjacent grid
// steps are axis-aligned so a turn can never cut a diagonal across a corner.
const SCALE = 4, BODY = .31;
export class Grid {
  readonly cols:number;
  readonly rows:number;
  private readonly mask:Uint8Array;
  private readonly x0:number;
  private readonly z0:number;
  constructor(readonly bounds:Rect, readonly fixtures:Rect[]) {
    this.cols = Math.round(bounds.w*SCALE)+1;
    this.rows = Math.round(bounds.d*SCALE)+1;
    this.mask = new Uint8Array(this.cols*this.rows);
    this.x0 = bounds.x - bounds.w/2;
    this.z0 = bounds.z - bounds.d/2;
    // Fill only cells touched by a fixture. A new live event never rebuilds the grid.
    for (const r of fixtures) {
      const left = Math.ceil((r.x - r.w/2 - BODY - this.x0)*SCALE);
      const right = Math.floor((r.x + r.w/2 + BODY - this.x0)*SCALE);
      const near = Math.ceil((r.z - r.d/2 - BODY - this.z0)*SCALE);
      const far = Math.floor((r.z + r.d/2 + BODY - this.z0)*SCALE);
      for (let row=near;row<=far;row++) this.mask.fill(1, row*this.cols + left, row*this.cols + right+1);
    }
    for (let i=0; i<this.mask.length; i++) {
      const col=i%this.cols, row=Math.floor(i/this.cols);
      if (col<2 || row<2 || col>=this.cols-2 || row>=this.rows-2) this.mask[i]=1;
    }
  }

  clear(x:number,z:number) {
    if (x < this.x0+BODY || z < this.z0+BODY || x > this.x0+this.bounds.w-BODY || z > this.z0+this.bounds.d-BODY) return false;
    return !this.fixtures.some(b => Math.abs(b.x-x) <= b.w/2+BODY && Math.abs(b.z-z) <= b.d/2+BODY);
  }

  private cell(p:Point) {return Math.round((p.z-this.z0)*SCALE)*this.cols + Math.round((p.x-this.x0)*SCALE);}
  private point(cell:number):Point {return {x:this.x0+(cell%this.cols)/SCALE, z:this.z0+Math.floor(cell/this.cols)/SCALE};}

  /** Breadth-first search is exact on this uniformly weighted, bounded lattice.
   * Only called on a recorded move, never during a render or a status refresh. */
  route(from:Point, to:Point):Point[] {
    const start = this.cell(from), finish = this.cell(to);
    if (!this.clear(from.x,from.z) || !this.clear(to.x,to.z) || this.mask[start] || this.mask[finish]) return [];
    const queue = new Int32Array(this.mask.length);
    const previous = new Int32Array(this.mask.length).fill(-1);
    let head = 0, tail = 1;
    queue[0] = start;
    previous[start] = start;
    const offsets = [1,-1,this.cols,-this.cols];
    while (head < tail && previous[finish]===-1) {
      const cell = queue[head++];
      for (const offset of offsets) {
        const next = cell + offset;
        if (!this.mask[next] && previous[next]===-1) {
          queue[tail++] = next;
          previous[next] = cell;
        }
      }
    }
    if (previous[finish]===-1) return [];
    const waypoints:Point[] = [];
    let direction = 0;
    for (let i=finish; i!==start; i=previous[i]) {
      if (i-previous[i]!==direction) waypoints.push(this.point(i));
      direction = i-previous[i];
    }
    waypoints.push(this.point(start));
    return waypoints.reverse();
  }
}

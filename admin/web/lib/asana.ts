// Pure helpers for the Asana page: day maths, warning signals, sorting, grouping and the update text.
type Fields = Record<string, string>;
export type Task = {
  gid: string; name: string; snippet: string; due: string | null; dueFrom?: 'due' | 'custom' | null; bucket: string; url: string | null;
  completed: boolean; completedAt: string | null; createdAt?: string | null; modifiedAt?: string | null; createdBy?: string | null;
  project: string | null; sprint?: string | null; sprints?: number; section: string | null; parent: string | null; subtasks: number; fields: Fields; contextLabel?: string;
};
export type Handed = Task & { assignee: string | null; bot: boolean };
export type Reply = {
  gid: string; name: string; url: string | null; project: string | null; completed: boolean; mine: boolean; assignee: string | null;
  by: string | null; bot: boolean; at: string; text: string; count: number; mentioned: boolean;
};
export type SortKey = 'due' | 'priority' | 'project' | 'idle';

export const utcDay = (at: string) => new Date(at).toLocaleDateString('en-CA', { timeZone: 'UTC' });
export const asDate = (d: string) => new Date(d + 'T00:00:00');
export const shortDay = (d: string) => asDate(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
export const daysBetween = (from: string, to: string) => Math.round((asDate(to).getTime() - asDate(from).getTime()) / 864e5);
/** Asana sends date fields as 2026-12-15T00:00:00.000Z. */
export const fieldText = (v: string) => (/^\d{4}-\d{2}-\d{2}T00:00/.test(v) ? shortDay(v.slice(0, 10)) : v);
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const priorityOf = (t: Task) => Object.entries(t.fields).find(([k]) => /priority/i.test(k))?.[1];
export const idleDays = (t: Task, today: string) => (t.modifiedAt ? Math.max(0, daysBetween(utcDay(t.modifiedAt), today)) : 0);

/** Short reasons a task needs a look: it waits on someone, nobody touched it, it keeps moving to the next sprint. */
export function signals(t: Task, today: string): string[] {
  if (t.completed) return [];
  const idle = idleDays(t, today), out: string[] = [];
  if (t.section && /await|wait|hold|block|incident/i.test(t.section)) out.push(t.section.replace(/^[^\p{L}\p{N}]+/u, ''));
  if (idle >= 7) out.push(`idle ${idle}d`);
  if ((t.sprints || 0) >= 3) out.push(`${t.sprints} sprints`);
  return out;
}

const weight = (t: Task) => {
  const p = priorityOf(t) || '';
  return /urgent|critical|highest|p0/i.test(p) ? 0 : /high|p1/i.test(p) ? 1 : /med|normal|p2/i.test(p) ? 2 : p ? 3 : 4;
};
const byDue = (a: Task, b: Task) => (a.due || '9999').localeCompare(b.due || '9999');
export function sortTasks(tasks: Task[], key: SortKey, today: string): Task[] {
  const order: Record<SortKey, (a: Task, b: Task) => number> = {
    due: byDue,
    priority: (a, b) => weight(a) - weight(b),
    project: (a, b) => (a.project || a.parent || '~').localeCompare(b.project || b.parent || '~'),
    idle: (a, b) => idleDays(b, today) - idleDays(a, today),
  };
  return [...tasks].sort((a, b) => Number(a.completed) - Number(b.completed) || order[key](a, b) || byDue(a, b));
}

export type Person = { name: string; kind: 'person' | 'bot' | 'none'; tasks: Handed[]; late: number };
/** Tasks I handed over, per person: people with late work first, then the bot, then tasks nobody owns. */
export function byPerson(tasks: Handed[]): Person[] {
  const people = new Map<string, Person>();
  for (const t of tasks) {
    const kind = !t.assignee ? 'none' : t.bot ? 'bot' : 'person', name = t.assignee || 'No assignee';
    const p = people.get(name) || { name, kind, tasks: [], late: 0 };
    p.tasks.push(t);
    if (t.bucket === 'overdue') p.late++;
    people.set(name, p);
  }
  const rank = { person: 0, bot: 1, none: 2 };
  return Array.from(people.values()).sort((a, b) => rank[a.kind] - rank[b.kind] || b.late - a.late || b.tasks.length - a.tasks.length || a.name.localeCompare(b.name));
}

/** The working day before today, so a Monday update also covers Friday and the weekend. */
export function lastWorkday(today: string): string {
  const d = asDate(today);
  do d.setDate(d.getDate() - 1); while (d.getDay() === 0 || d.getDay() === 6);
  return iso(d);
}

export function updateText(open: Task[], done: Task[], first: Task[], handed: Handed[], today: string): string {
  const since = lastWorkday(today);
  const late = open.filter(t => t.bucket === 'overdue').sort(byDue);
  const next = [...first, ...open.filter(t => !first.includes(t) && t.due && t.due >= today && daysBetween(today, t.due) <= 7).sort(byDue)];
  const closed = done.filter(t => t.completedAt && utcDay(t.completedAt) >= since);
  const block = (title: string, tasks: Task[], line: (t: Task) => string) => tasks.length
    ? [`${title} (${tasks.length})`, ...tasks.slice(0, 6).map(t => `- ${line(t)}`), ...(tasks.length > 6 ? [`- and ${tasks.length - 6} more`] : [])].join('\n') : '';
  const waiting = byPerson(handed).filter(p => p.kind === 'person');
  return [
    `Update, ${shortDay(today)}`,
    block(`Done since ${shortDay(since)}`, closed, t => t.name),
    block('Next', next, t => t.name + (t.due ? `, due ${shortDay(t.due)}` : '')),
    block('Late', late.filter(t => !next.includes(t)), t => `${t.name}, was due ${shortDay(t.due!)}`),
    waiting.length ? ['Waiting on', ...waiting.map(p => `- ${p.name}: ${p.tasks.length} open${p.late ? `, ${p.late} late` : ''}`)].join('\n') : '',
  ].filter(Boolean).join('\n\n');
}

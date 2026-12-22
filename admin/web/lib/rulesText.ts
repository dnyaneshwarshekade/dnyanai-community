import { Document, parseDocument } from 'yaml';

export type Rules = Record<string, any>;
export type Format = 'yaml' | 'json';

/** Rules as editable text. YAML carries the help text as comments. */
export function toText(rules: Rules, format: Format, help: Record<string, string> = {}): string {
  if (format === 'json') return JSON.stringify(rules, null, 2) + '\n';
  const doc = new Document(rules, { aliasDuplicateObjects: false });
  for (const [i, pair] of ((doc.contents as any)?.items || []).entries()) {
    const note = help[pair.key.value];
    if (note) pair.key.commentBefore = ' ' + note;
    pair.key.spaceBefore = i > 0;
  }
  return doc.toString({ lineWidth: 0 });
}

// Long ids do not fit a JavaScript number, so they become text instead of being rounded.
const exact = (v: any): any =>
  typeof v === 'bigint' ? (Number.isSafeInteger(Number(v)) ? Number(v) : String(v))
    : Array.isArray(v) ? v.map(exact)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, exact(x)])) : v;

/** Reads YAML or JSON (JSON is also valid YAML). Throws with the line of the first mistake. */
export function fromText(text: string, format: Format = 'yaml'): Rules {
  if (format === 'json') JSON.parse(text);
  const doc = parseDocument(text, { intAsBigInt: true });
  if (doc.errors.length) throw new Error(doc.errors[0].message.split('\n')[0].replace(/:$/, ''));
  const value = exact(doc.toJS());
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The file must be a list of settings, such as defaultRole: ask');
  return value;
}

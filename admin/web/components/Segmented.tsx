'use client';
import { useId, type CSSProperties, type ReactNode } from 'react';
import { cx } from '@/lib/format';

/** One choice out of a few, with a thumb that slides to it. Without onChange it only shows the value.
 *  An option may carry a third item: a tooltip that says what the choice means. */
export function Segmented({ label, value, options, onChange, disabled, className }: {
  label: string; value: string; options: ([string, ReactNode] | [string, ReactNode, string])[]; onChange?: (v: string) => void; disabled?: boolean; className?: string;
}) {
  const name = useId();
  const i = options.findIndex(o => o[0] === value);
  return <div className={cx('sg', i < 0 && 'none', !onChange && 'readonly', className)} role={onChange ? 'radiogroup' : undefined} aria-label={label}
    style={{ '--n': options.length, '--i': Math.max(0, i) } as CSSProperties}>
    <span className="sg-thumb" aria-hidden />
    {options.map(([v, text, title]) => onChange
      ? <label key={v} title={title}><input type="radio" name={name} checked={v === value} disabled={disabled} onChange={() => onChange(v)} /><span>{text}</span></label>
      : <span key={v} className={cx('sg-item', v === value && 'on')} title={title}>{text}</span>)}
  </div>;
}

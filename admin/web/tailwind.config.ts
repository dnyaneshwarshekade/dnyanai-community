import type { Config } from 'tailwindcss';

const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

const config: Config = {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}', './views/**/*.{ts,tsx}'],
  darkMode: ['selector', '[data-theme="dark"]'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-open-sans)', 'Open Sans', 'Helvetica Neue', 'Roboto', 'Arial', 'sans-serif'],
        mono: ['Monaco', 'Menlo', 'Consolas', 'Courier New', 'monospace'],
      },
      fontSize: {
        metric: ['2.625rem', { lineHeight: '3rem', fontWeight: '700' }],
        'page-title': ['1.5rem', { lineHeight: '1.875rem', fontWeight: '700' }],
        'section-title': ['1.125rem', { lineHeight: '1.375rem', fontWeight: '700' }],
        body: ['0.875rem', { lineHeight: '1.25rem' }],
        'body-sm': ['0.8125rem', { lineHeight: '1.125rem' }],
        label: ['0.75rem', { lineHeight: '1rem', fontWeight: '700' }],
        caption: ['0.75rem', { lineHeight: '1rem' }],
      },
      borderRadius: { field: '.25rem', control: '.5rem', card: '.75rem', panel: '1rem' },
      colors: {
        page: v('page'),
        surface: { DEFAULT: v('surface'), raised: v('raised'), sunk: v('sunk'), hover: v('hover'), active: v('active') },
        line: { subtle: v('line-subtle'), DEFAULT: v('line'), strong: v('line-strong') },
        fg: { DEFAULT: v('fg'), muted: v('fg-muted'), subtle: v('fg-subtle'), 'on-solid': v('on-solid') },
        brand: { DEFAULT: v('brand'), accent: v('brand-accent'), hover: v('brand-hover') },
        ok: { DEFAULT: v('ok'), bg: v('ok-bg'), line: v('ok-line'), ink: v('ok-ink') },
        bad: { DEFAULT: v('bad'), bg: v('bad-bg'), line: v('bad-line'), ink: v('bad-ink') },
        warn: { DEFAULT: v('warn'), bg: v('warn-bg'), line: v('warn-line'), ink: v('warn-ink') },
        info: { DEFAULT: v('info'), bg: v('info-bg'), line: v('info-line'), ink: v('info-ink') },
      },
      boxShadow: { raised: 'var(--shadow-raised)', overlay: 'var(--shadow-overlay)', modal: 'var(--shadow-modal)' },
    },
  },
  plugins: [],
};
export default config;

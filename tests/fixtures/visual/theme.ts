/**
 * The DeepSeek Harness design tokens the panel's stylesheet reads. The real host serves `--dsw-alias-*` (theme aliases) and
 * `--ds-*` (type) from its own bundle, which a capture without a host cannot load, so the fixture restates a light-theme,
 * Chinese-font-stack reading of them here. A capture made from this file shows the panel's layout and copy faithfully, not
 * the host's exact colours: a token change in DSH reaches the capture only when this file follows it.
 */

/** Colour aliases of DSH's light theme, by the names the panel's stylesheet uses. */
const ALIASES: Record<string, string> = {
  'bg-platform': '#ffffff',
  'bg-module-platform': '#f3f4f6',
  'bg-module-platform-hover': '#e9ebef',
  'bg-block': '#ffffff',
  'label-primary': '#111827',
  'label-secondary': '#4b5563',
  'label-tertiary': '#6b7280',
  'label-quaternary': '#9ca3af',
  'label-inverse': '#ffffff',
  'border-l1': '#e5e7eb',
  'border-l2': '#d1d5db',
  'border-l3': '#e5e7eb',
  'border-hover': '#9ca3af',
  brand: '#3b82f6',
  'brand-hover': '#2563eb',
  'brand-light': '#eff6ff',
  'toast-bg': '#1f2937',
  danger: '#dc2626',
  warning: '#d97706',
  success: '#059669',
  info: '#2563eb',
  'static-neutral-bluish-00': '#ffffff',
  'shadow-lv1': '0 1px 2px rgba(17, 24, 39, 0.06)',
  'shadow-lv2': '0 2px 8px rgba(17, 24, 39, 0.08)',
  'shadow-lv3': '0 8px 24px rgba(17, 24, 39, 0.12)',
}

/** The tokens as CSS custom properties on `:root`, in a stable order so the page's bytes never vary between runs. */
export function designTokens(): string {
  const font = `-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans CJK SC', 'Source Han Sans SC', 'Microsoft YaHei', 'Segoe UI', sans-serif`
  return [
    ':root {',
    ...Object.entries(ALIASES).map(([name, value]) => `  --dsw-alias-${name}: ${value};`),
    `  --ds-font-family: ${font};`,
    `  --ds-font-family-code: Menlo, 'DejaVu Sans Mono', monospace;`,
    '  color-scheme: light;',
    '}',
    '',
  ].join('\n')
}

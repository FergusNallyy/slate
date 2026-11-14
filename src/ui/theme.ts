/**
 * Theme — light / dark / system, and palette-token resolution.
 *
 * STUB. Owned by the `theme` agent. Signatures frozen.
 *
 * Why tokens rather than hex in the file format: a board authored in dark mode
 * must stay legible when reopened in light mode. Shapes store `t:accent3`; this
 * module turns that into a concrete CSS colour for the active theme. A literal
 * `#rrggbb` is passed through untouched, as the deliberate escape hatch.
 *
 * Canvas cannot read CSS variables, so resolution reads the computed custom
 * properties ONCE per theme change into a lookup table. resolveColor() is called
 * per shape per frame — it must be a map lookup, never getComputedStyle.
 */

import type { Color } from '@/core/types';
import type { ColorResolver } from '@/render/backends/types';

export type ThemeMode = 'light' | 'dark' | 'system';

/** Token names available to shapes. Keep in sync with styles/tokens.css. */
export const PALETTE_TOKENS = [
  'ink',
  'inkMuted',
  'surface',
  'surfaceAlt',
  'grid',
  'transparent',
  'accent1',
  'accent2',
  'accent3',
  'accent4',
  'accent5',
  'accent6',
  'accent7',
  'accent8',
  'accent9',
  'accent10',
  'accent11',
  'accent12',
] as const;

export type PaletteToken = (typeof PALETTE_TOKENS)[number];

export interface Theme {
  readonly mode: ThemeMode;
  /** The theme actually in force once 'system' is resolved. */
  readonly effective: 'light' | 'dark';
  readonly highContrast: boolean;

  setMode(mode: ThemeMode): void;
  setHighContrast(on: boolean): void;

  /** Stable function identity; safe to hand to the renderer once. */
  readonly resolve: ColorResolver;

  /** Fires after the lookup table is rebuilt, so callers can invalidate. */
  subscribe(fn: () => void): () => void;
}

// Track warned tokens to avoid spam
const warnedTokens = new Set<string>();

function warnUnknownToken(tokenName: string): void {
  if (!warnedTokens.has(tokenName)) {
    warnedTokens.add(tokenName);
    console.warn(`Unknown theme token: t:${tokenName}`);
  }
}

/** Standalone resolution against an explicit table, for export and tests. */
export function resolveWith(table: Record<string, string>, c: Color): string {
  // Passthrough for literal hex colors
  if (c.startsWith('#')) {
    return c;
  }

  // Resolve palette tokens
  if (c.startsWith('t:')) {
    const tokenName = c.slice(2);
    const cssVarName = `--t-${tokenName}`;
    const value = table[cssVarName];

    if (value) {
      return value;
    }

    // Try fallback to 't:ink' if not ink itself
    if (tokenName !== 'ink') {
      const inkValue = table['--t-ink'];
      if (inkValue) {
        warnUnknownToken(tokenName);
        return inkValue;
      }
    }

    // Last resort fallback
    warnUnknownToken(tokenName);
    return '#888';
  }

  // Malformed color, shouldn't happen but be defensive
  warnUnknownToken(String(c));
  return '#888';
}

export function createTheme(root: HTMLElement): Theme {
  // Mutable lookup table rebuilt on theme changes
  let table: Record<string, string> = {};

  // Current state
  let mode: ThemeMode = 'system';
  let highContrast = false;
  let effective: 'light' | 'dark' = 'light';

  // Subscribers for theme changes
  const subscribers = new Set<() => void>();

  // System preference listener
  let mediaQuery: MediaQueryList | null = null;
  let mediaQueryListener: ((e: MediaQueryListEvent) => void) | null = null;

  /**
   * Rebuild the lookup table from computed CSS custom properties.
   * Called once per theme change (not per frame).
   */
  function rebuildTable(): void {
    const styles = getComputedStyle(root);
    const newTable: Record<string, string> = {};

    for (const tokenName of PALETTE_TOKENS) {
      const cssVarName = `--t-${tokenName}`;
      const value = styles.getPropertyValue(cssVarName).trim();
      if (value) {
        newTable[cssVarName] = value;
      }
    }

    table = newTable;
  }

  /**
   * Update the effective theme based on current mode and system preference.
   */
  function updateEffective(): void {
    if (mode === 'dark') {
      effective = 'dark';
    } else if (mode === 'light') {
      effective = 'light';
    } else {
      // 'system' mode — check media query
      if (mediaQuery) {
        effective = mediaQuery.matches ? 'dark' : 'light';
      } else {
        effective = 'light';
      }
    }
  }

  /**
   * Apply the current mode to the DOM and rebuild state.
   */
  function applyMode(): void {
    if (mode === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', mode);
    }

    updateEffective();
    rebuildTable();
    notifySubscribers();
  }

  /**
   * Apply high-contrast mode to the DOM and rebuild state.
   */
  function applyContrast(): void {
    if (highContrast) {
      root.setAttribute('data-contrast', 'high');
    } else {
      root.removeAttribute('data-contrast');
    }

    rebuildTable();
    notifySubscribers();
  }

  /**
   * Notify all subscribers that the theme has changed.
   */
  function notifySubscribers(): void {
    subscribers.forEach(fn => fn());
  }

  /**
   * Set up or tear down the system preference listener.
   */
  function setupSystemListener(): void {
    // Clean up old listener
    if (mediaQueryListener !== null && mediaQuery !== null) {
      mediaQuery.removeEventListener('change', mediaQueryListener);
      mediaQueryListener = null;
    }

    // If in 'system' mode, listen to system preference
    if (mode === 'system') {
      mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      mediaQueryListener = () => {
        updateEffective();
        rebuildTable();
        notifySubscribers();
      };
      mediaQuery.addEventListener('change', mediaQueryListener);
    } else {
      mediaQuery = null;
    }
  }

  /**
   * Restore saved preferences from localStorage.
   */
  function restorePreferences(): void {
    try {
      const savedMode = localStorage.getItem('slate.theme');
      if (savedMode === 'light' || savedMode === 'dark' || savedMode === 'system') {
        mode = savedMode;
      }
    } catch {
      // localStorage may be unavailable in restricted contexts
    }

    try {
      const savedContrast = localStorage.getItem('slate.contrast');
      highContrast = savedContrast === 'true';
    } catch {
      // localStorage may be unavailable in restricted contexts
    }
  }

  /**
   * Persist current preferences to localStorage.
   */
  function persistPreferences(): void {
    try {
      localStorage.setItem('slate.theme', mode);
    } catch {
      // localStorage may be unavailable in restricted contexts
    }

    try {
      localStorage.setItem('slate.contrast', String(highContrast));
    } catch {
      // localStorage may be unavailable in restricted contexts
    }
  }

  // Initialize theme from localStorage and DOM
  restorePreferences();
  setupSystemListener();
  applyMode();
  applyContrast();

  // Stable resolve function — closure over the mutable table reference.
  // This function identity is fixed at startup and safe to pass to the renderer once.
  const resolve: ColorResolver = (c: Color) => resolveWith(table, c);

  return {
    get mode() {
      return mode;
    },

    get effective() {
      return effective;
    },

    get highContrast() {
      return highContrast;
    },

    setMode(newMode: ThemeMode) {
      if (mode !== newMode) {
        mode = newMode;
        persistPreferences();
        setupSystemListener();
        applyMode();
      }
    },

    setHighContrast(on: boolean) {
      if (highContrast !== on) {
        highContrast = on;
        persistPreferences();
        applyContrast();
      }
    },

    resolve,

    subscribe(fn: () => void) {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
  };
}

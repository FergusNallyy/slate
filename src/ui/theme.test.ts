// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveWith, createTheme } from './theme';

// Mock window.matchMedia for jsdom
function mockMatchMedia(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-color-scheme: dark)' ? false : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(), // Deprecated, but sometimes needed
      removeListener: vi.fn(), // Deprecated, but sometimes needed
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('resolveWith', () => {
  it('passes through hex colors unchanged', () => {
    const table: Record<string, string> = {};
    expect(resolveWith(table, '#ff0000')).toBe('#ff0000');
    expect(resolveWith(table, '#00ff00ff')).toBe('#00ff00ff');
    expect(resolveWith(table, '#abc')).toBe('#abc');
  });

  it('resolves tokens from the lookup table', () => {
    const table: Record<string, string> = {
      '--t-ink': '#1a1a1e',
      '--t-accent3': '#19a974',
    };

    expect(resolveWith(table, 't:ink')).toBe('#1a1a1e');
    expect(resolveWith(table, 't:accent3')).toBe('#19a974');
  });

  it('falls back to t:ink for unknown tokens', () => {
    const table: Record<string, string> = {
      '--t-ink': '#1a1a1e',
    };

    expect(resolveWith(table, 't:unknown')).toBe('#1a1a1e');
  });

  it('falls back to #888 when t:ink is also missing', () => {
    const table: Record<string, string> = {};

    expect(resolveWith(table, 't:unknown')).toBe('#888');
  });

  it('handles malformed input gracefully', () => {
    const table: Record<string, string> = {
      '--t-ink': '#1a1a1e',
    };

    // Missing the colon
    expect(resolveWith(table, 'tunknown' as any)).toBe('#888');
  });

  it('warns once per unknown token name', () => {
    const table: Record<string, string> = { '--t-ink': '#1a1a1e' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // First use of unknown token
    resolveWith(table, 't:badtoken1');
    expect(warnSpy).toHaveBeenCalledWith('Unknown theme token: t:badtoken1');

    // Using the same unknown token again — should not warn again
    resolveWith(table, 't:badtoken1');
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Different unknown token — should warn
    resolveWith(table, 't:badtoken2');
    expect(warnSpy).toHaveBeenCalledWith('Unknown theme token: t:badtoken2');
    expect(warnSpy).toHaveBeenCalledTimes(2);

    warnSpy.mockRestore();
  });

  it('handles edge case where t:ink itself is missing from table', () => {
    const table: Record<string, string> = {};

    expect(resolveWith(table, 't:ink')).toBe('#888');
  });
});

describe('createTheme', () => {
  let root: HTMLElement;

  beforeEach(() => {
    // Mock matchMedia before creating the theme
    mockMatchMedia();

    // Use document.documentElement as the root (the <html> element)
    root = document.documentElement;

    // Clear any existing attributes
    root.removeAttribute('data-theme');
    root.removeAttribute('data-contrast');

    // Add CSS variables to the root via a style element
    const style = document.createElement('style');
    style.textContent = `
      :root {
        --t-ink: #1a1a1e;
        --t-inkMuted: #6b6b76;
        --t-surface: #ffffff;
        --t-surfaceAlt: #f4f4f6;
        --t-grid: #c9c9d2;
        --t-accent1: #2f6fed;
        --t-accent2: #2aa198;
        --t-accent3: #19a974;
        --t-accent4: #7a5af5;
        --t-accent5: #d9480f;
        --t-accent6: #e03131;
        --t-accent7: #c2255c;
        --t-accent8: #f08c00;
        --t-accent9: #5c7cfa;
        --t-accent10: #0b7285;
        --t-accent11: #495057;
        --t-accent12: #846358;
      }

      @media (prefers-color-scheme: dark) {
        :root:not([data-theme='light']) {
          --t-ink: #ececf1;
          --t-accent1: #6d9bff;
          --t-accent3: #4ade80;
        }
      }

      :root[data-theme='dark'] {
        --t-ink: #ececf1;
        --t-accent1: #6d9bff;
        --t-accent3: #4ade80;
      }

      :root[data-contrast='high'] {
        --t-ink: #000000;
        --t-grid: #8a8a94;
      }

      :root[data-theme='dark'][data-contrast='high'] {
        --t-ink: #ffffff;
        --t-grid: #6a6a76;
      }
    `;
    document.head.appendChild(style);

    // Clear localStorage
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('creates a theme with initial state', () => {
    const theme = createTheme(root);

    expect(theme.mode).toBe('system');
    expect(theme.highContrast).toBe(false);
    expect(theme.effective).toBe('light'); // Default in jsdom
  });

  it('resolves colors through the theme', () => {
    const theme = createTheme(root);

    // Hex colors pass through
    expect(theme.resolve('#ff0000')).toBe('#ff0000');

    // Tokens are resolved
    expect(theme.resolve('t:ink')).toBe('#1a1a1e');
    expect(theme.resolve('t:accent1')).toBe('#2f6fed');
  });

  it('setMode updates the theme mode', () => {
    const theme = createTheme(root);

    expect(theme.mode).toBe('system');

    theme.setMode('dark');
    expect(theme.mode).toBe('dark');
    expect(theme.effective).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');

    theme.setMode('light');
    expect(theme.mode).toBe('light');
    expect(theme.effective).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');

    theme.setMode('system');
    expect(theme.mode).toBe('system');
    expect(root.hasAttribute('data-theme')).toBe(false);
  });

  it('setHighContrast toggles the data-contrast attribute', () => {
    const theme = createTheme(root);

    expect(theme.highContrast).toBe(false);
    expect(root.hasAttribute('data-contrast')).toBe(false);

    theme.setHighContrast(true);
    expect(theme.highContrast).toBe(true);
    expect(root.getAttribute('data-contrast')).toBe('high');

    theme.setHighContrast(false);
    expect(theme.highContrast).toBe(false);
    expect(root.hasAttribute('data-contrast')).toBe(false);
  });

  it('notifies subscribers on mode change', () => {
    const theme = createTheme(root);
    const subscriber = vi.fn();

    const unsubscribe = theme.subscribe(subscriber);

    theme.setMode('dark');
    expect(subscriber).toHaveBeenCalledTimes(1);

    theme.setMode('light');
    expect(subscriber).toHaveBeenCalledTimes(2);

    unsubscribe();
    theme.setMode('dark');
    expect(subscriber).toHaveBeenCalledTimes(2); // Not called after unsubscribe
  });

  it('notifies subscribers on contrast change', () => {
    const theme = createTheme(root);
    const subscriber = vi.fn();

    theme.subscribe(subscriber);

    theme.setHighContrast(true);
    expect(subscriber).toHaveBeenCalledTimes(1);

    theme.setHighContrast(false);
    expect(subscriber).toHaveBeenCalledTimes(2);
  });

  it('persists mode to localStorage', () => {
    const theme = createTheme(root);

    theme.setMode('dark');
    expect(localStorage.getItem('slate.theme')).toBe('dark');

    theme.setMode('light');
    expect(localStorage.getItem('slate.theme')).toBe('light');

    theme.setMode('system');
    expect(localStorage.getItem('slate.theme')).toBe('system');
  });

  it('persists contrast to localStorage', () => {
    const theme = createTheme(root);

    theme.setHighContrast(true);
    expect(localStorage.getItem('slate.contrast')).toBe('true');

    theme.setHighContrast(false);
    expect(localStorage.getItem('slate.contrast')).toBe('false');
  });

  it('restores saved preferences from localStorage', () => {
    localStorage.setItem('slate.theme', 'dark');
    localStorage.setItem('slate.contrast', 'true');

    const theme = createTheme(root);

    expect(theme.mode).toBe('dark');
    expect(theme.highContrast).toBe(true);
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.getAttribute('data-contrast')).toBe('high');
  });

  it('maintains stable resolve function identity', () => {
    const theme = createTheme(root);
    const resolve1 = theme.resolve;

    theme.setMode('dark');
    const resolve2 = theme.resolve;

    // The resolve function should have the same identity
    expect(resolve1).toBe(resolve2);

    // But it should still resolve colors correctly with updated table
    expect(resolve1('t:ink')).toBe('#ececf1'); // Dark mode value
  });

  it('handles localStorage unavailability gracefully', () => {
    // Mock localStorage to throw
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });

    // Should not throw
    const theme = createTheme(root);
    expect(theme.mode).toBe('system');

    // setMode should also not throw
    theme.setMode('dark');
    expect(theme.mode).toBe('dark');

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it('does not call setMode multiple times with the same value', () => {
    const theme = createTheme(root);
    const subscriber = vi.fn();
    theme.subscribe(subscriber);

    // Clear the initial call count
    subscriber.mockClear();

    theme.setMode('system');
    expect(subscriber).not.toHaveBeenCalled();

    theme.setMode('system');
    expect(subscriber).not.toHaveBeenCalled();
  });

  it('does not call setHighContrast multiple times with the same value', () => {
    const theme = createTheme(root);
    const subscriber = vi.fn();
    theme.subscribe(subscriber);

    subscriber.mockClear();

    theme.setHighContrast(false);
    expect(subscriber).not.toHaveBeenCalled();

    theme.setHighContrast(false);
    expect(subscriber).not.toHaveBeenCalled();
  });

  it('updates effective when switching to dark mode', () => {
    const theme = createTheme(root);

    expect(theme.effective).toBe('light');

    theme.setMode('dark');
    expect(theme.effective).toBe('dark');

    theme.setMode('light');
    expect(theme.effective).toBe('light');
  });
});

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardId, BoardMeta, Doc } from '@/core/types';
import { BoardFsError } from '@/io/fs';
import type { BoardFs, SaveResult } from '@/io/fs';
import {
  TEMPLATES,
  boardMatches,
  buildTemplate,
  describeFsError,
  filterBoards,
  formatRelativeTime,
  mountLibrary,
  sortBoards,
} from '@/ui/library';
import type { LibraryHandle } from '@/ui/library';

// ---------------------------------------------------------------------------
// Fake in-memory BoardFs
// ---------------------------------------------------------------------------

function meta(id: string, title: string, over: Partial<BoardMeta> = {}): BoardMeta {
  return {
    id,
    title,
    file: `${id}.wb.json`,
    createdAt: 1000,
    modifiedAt: 1000,
    tags: [],
    favourite: false,
    thumb: null,
    ...over,
  };
}

class FakeFs implements BoardFs {
  boards: BoardMeta[];
  trashed: BoardMeta[] = [];
  calls: string[] = [];
  failures = new Map<string, Error>();
  thumbCalls = 0;
  private n = 0;

  constructor(boards: BoardMeta[]) {
    this.boards = boards.map((b) => ({ ...b, tags: [...b.tags] }));
  }

  private hit(op: string): void {
    this.calls.push(op);
    const f = this.failures.get(op);
    if (f) throw f;
  }
  describe = (): string => 'Documents\\Whiteboards';
  async init(): Promise<void> {
    this.hit('init');
  }
  async list(): Promise<BoardMeta[]> {
    this.hit('list');
    return this.boards.map((b) => ({ ...b, tags: [...b.tags] }));
  }
  async listTrash(): Promise<BoardMeta[]> {
    this.hit('listTrash');
    return this.trashed.map((b) => ({ ...b }));
  }
  async load(): Promise<Doc> {
    throw new BoardFsError('unsupported', 'not used');
  }
  async save(): Promise<SaveResult> {
    throw new BoardFsError('unsupported', 'not used');
  }
  async create(title: string, _doc?: Doc): Promise<BoardMeta> {
    this.hit('create');
    const m = meta(`new${(this.n += 1)}`, title, { modifiedAt: 9000, createdAt: 9000 });
    this.boards.unshift(m);
    return { ...m };
  }
  async rename(id: BoardId, title: string): Promise<void> {
    this.hit('rename');
    const b = this.boards.find((x) => x.id === id);
    if (b) b.title = title;
  }
  async duplicate(id: BoardId): Promise<BoardMeta> {
    this.hit('duplicate');
    const src = this.boards.find((x) => x.id === id);
    if (!src) throw new BoardFsError('not-found', 'gone', id);
    const m = meta(`dup${(this.n += 1)}`, `${src.title} copy`, { modifiedAt: 8000 });
    this.boards.unshift(m);
    return { ...m };
  }
  async trash(id: BoardId): Promise<void> {
    this.hit('trash');
    const i = this.boards.findIndex((x) => x.id === id);
    const [m] = this.boards.splice(i, 1);
    if (m) this.trashed.unshift(m);
  }
  async restore(id: BoardId): Promise<void> {
    this.hit('restore');
    const i = this.trashed.findIndex((x) => x.id === id);
    const [m] = this.trashed.splice(i, 1);
    if (m) this.boards.unshift(m);
  }
  async purge(id: BoardId): Promise<void> {
    this.hit('purge');
    this.trashed = this.trashed.filter((x) => x.id !== id);
  }
  async thumbUrl(id: BoardId): Promise<string | null> {
    this.thumbCalls += 1;
    this.hit('thumbUrl');
    return `blob:fake/${id}`;
  }
  async writeThumb(): Promise<void> {}
  async setTags(): Promise<void> {}
  async setFavourite(id: BoardId, favourite: boolean): Promise<void> {
    this.hit('setFavourite');
    const b = this.boards.find((x) => x.id === id);
    if (b) b.favourite = favourite;
  }
  async writeJournal(): Promise<void> {}
  async readJournal(): Promise<null> {
    return null;
  }
  async clearJournal(): Promise<void> {}
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const NOW = 10_000_000;
const HOUR = 3_600_000;

function sample(): BoardMeta[] {
  return [
    meta('a', 'Alpha plan', { modifiedAt: NOW - 3 * HOUR, createdAt: 300, tags: ['work', 'roadmap'] }),
    meta('b', 'Beta sketch', { modifiedAt: NOW - HOUR, createdAt: 100, tags: ['art'] }),
    meta('c', 'charlie notes', { modifiedAt: NOW - 2 * HOUR, createdAt: 200, tags: [], favourite: true }),
  ];
}

let host: HTMLElement;
let lib: LibraryHandle | null = null;
let revoke: ReturnType<typeof vi.fn>;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  revoke = vi.fn();
  (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revoke;
});

afterEach(() => {
  lib?.destroy();
  lib = null;
  host.remove();
});

async function mount(fs: FakeFs, onOpen: (id: string) => void = () => {}): Promise<LibraryHandle> {
  lib = mountLibrary(host, fs, { onOpen, now: () => NOW });
  await lib.ready;
  await flush();
  return lib;
}

const cardEls = (): HTMLElement[] => Array.from(host.querySelectorAll<HTMLElement>('.lib-card'));
const visibleTitles = (): string[] =>
  cardEls()
    .filter((c) => !c.hidden)
    .map((c) => c.querySelector('.lib-title')?.textContent ?? '');
const q = <T extends HTMLElement>(sel: string, root: ParentNode = host): T => {
  const e = root.querySelector<T>(sel);
  if (!e) throw new Error(`missing ${sel}`);
  return e;
};
const card = (id: string): HTMLElement => q(`.lib-card[data-id="${id}"]`);
const search = (): HTMLInputElement => q('.lib-search');
function type(value: string): void {
  const s = search();
  s.value = value;
  s.dispatchEvent(new Event('input', { bubbles: true }));
}
const key = (target: Element, k: string): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('boardMatches / filterBoards', () => {
  const boards = sample();

  it('matches everything on an empty query', () => {
    expect(filterBoards(boards, '').length).toBe(3);
    expect(filterBoards(boards, '   ').length).toBe(3);
  });

  it('matches title, case-insensitively', () => {
    expect(filterBoards(boards, 'ALPHA').map((b) => b.id)).toEqual(['a']);
    expect(filterBoards(boards, 'Charlie').map((b) => b.id)).toEqual(['c']);
  });

  it('matches tags', () => {
    expect(filterBoards(boards, 'roadmap').map((b) => b.id)).toEqual(['a']);
    expect(filterBoards(boards, 'art').map((b) => b.id)).toEqual(['b']);
  });

  it('requires every term, across title and tag', () => {
    expect(filterBoards(boards, 'alpha work').map((b) => b.id)).toEqual(['a']);
    expect(filterBoards(boards, 'alpha art')).toEqual([]);
  });

  it('#term matches tags only', () => {
    expect(boardMatches(boards[0] as BoardMeta, '#work')).toBe(true);
    expect(boardMatches(boards[0] as BoardMeta, '#alpha')).toBe(false);
  });

  it('can restrict to favourites', () => {
    expect(filterBoards(boards, '', true).map((b) => b.id)).toEqual(['c']);
  });
});

describe('sortBoards', () => {
  const boards = sample();
  const ids = (k: Parameters<typeof sortBoards>[1]): string[] => sortBoards(boards, k).map((b) => b.id);

  it('modified is newest first', () => expect(ids('modified')).toEqual(['b', 'c', 'a']));
  it('created is newest first', () => expect(ids('created')).toEqual(['a', 'c', 'b']));
  it('title is A to Z ignoring case', () => expect(ids('title')).toEqual(['a', 'b', 'c']));

  it('does not mutate its input', () => {
    const copy = boards.map((b) => b.id);
    sortBoards(boards, 'title');
    expect(boards.map((b) => b.id)).toEqual(copy);
  });

  it('sorts numbers in titles naturally and breaks ties by id', () => {
    const t = [meta('2', 'Board 10'), meta('1', 'Board 2'), meta('0', 'Board 2')];
    expect(sortBoards(t, 'title').map((b) => b.id)).toEqual(['0', '1', '2']);
  });
});

describe('formatRelativeTime (fixed clock)', () => {
  const now = 1_700_000_000_000;
  const ago = (ms: number): string => formatRelativeTime(now - ms, now);
  const MIN = 60_000;
  const DAY = 24 * HOUR;

  it('says just now for the first minute and for clock skew', () => {
    expect(ago(0)).toBe('just now');
    expect(ago(59_000)).toBe('just now');
    expect(ago(-5000)).toBe('just now');
  });
  it('minutes', () => {
    expect(ago(MIN)).toBe('1 minute ago');
    expect(ago(5 * MIN)).toBe('5 minutes ago');
  });
  it('hours', () => {
    expect(ago(HOUR)).toBe('1 hour ago');
    expect(ago(2 * HOUR)).toBe('2 hours ago');
  });
  it('days, yesterday, weeks, months, years', () => {
    expect(ago(DAY)).toBe('yesterday');
    expect(ago(3 * DAY)).toBe('3 days ago');
    expect(ago(14 * DAY)).toBe('2 weeks ago');
    expect(ago(60 * DAY)).toBe('2 months ago');
    expect(ago(400 * DAY)).toBe('1 year ago');
  });
  it('returns empty for non-finite input', () => {
    expect(formatRelativeTime(NaN, now)).toBe('');
  });
});

describe('describeFsError', () => {
  it('distinguishes permission from not-found', () => {
    const p = describeFsError(new BoardFsError('permission', 'x'), 'D:\\Lib');
    const n = describeFsError(new BoardFsError('not-found', 'x'), 'D:\\Lib');
    expect(p.kind).toBe('permission');
    expect(n.kind).toBe('not-found');
    expect(p.title).not.toBe(n.title);
    expect(p.detail).toContain('D:\\Lib');
    expect(p.detail.toLowerCase()).toContain('denied');
    expect(n.detail.toLowerCase()).toContain('moved');
  });
  it('treats a non-BoardFsError as unknown and keeps its message', () => {
    const d = describeFsError(new Error('boom'), '');
    expect(d.kind).toBe('unknown');
    expect(d.detail).toContain('boom');
  });
});

describe('templates', () => {
  it('has the six requested templates', () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual(['blank', 'dots', 'kanban', 'matrix', 'flowchart', 'mindmap']);
  });

  it('every template builds a self-consistent Doc with the given title', () => {
    for (const t of TEMPLATES) {
      const doc = t.build('My title');
      expect(doc.title).toBe('My title');
      expect(doc.pages.length).toBe(1);
      const shapes = Object.values(doc.pages[0]?.shapes ?? {});
      const ids = new Set(shapes.map((s) => s.id));
      expect(ids.size).toBe(shapes.length);
      for (const s of shapes) {
        if (s.parent !== null) expect(ids.has(s.parent)).toBe(true);
        if (s.type === 'arrow') {
          for (const end of [s.start, s.end]) if (end.kind === 'bound') expect(ids.has(end.shape)).toBe(true);
        }
      }
    }
  });

  it('builds fresh ids each time', () => {
    expect(buildTemplate('kanban').id).not.toBe(buildTemplate('kanban').id);
  });

  it('kanban is three labelled frames', () => {
    const frames = Object.values(buildTemplate('kanban').pages[0]?.shapes ?? {}).filter((s) => s.type === 'frame');
    expect(frames.map((f) => (f.type === 'frame' ? f.name : ''))).toEqual(['To do', 'Doing', 'Done']);
  });

  it('matrix has four quadrants; blank and dot grid are empty and differ in background', () => {
    const quads = Object.values(buildTemplate('matrix').pages[0]?.shapes ?? {}).filter((s) => s.type === 'geo');
    expect(quads.length).toBe(4);
    const blank = buildTemplate('blank').pages[0];
    const dots = buildTemplate('dots').pages[0];
    expect(Object.keys(blank?.shapes ?? {}).length).toBe(0);
    expect(blank?.background.kind).toBe('none');
    expect(dots?.background.kind).toBe('dots');
  });

  it('flowchart arrows are bound and mind map has a centre plus five branches', () => {
    const flow = Object.values(buildTemplate('flowchart').pages[0]?.shapes ?? {});
    expect(flow.filter((s) => s.type === 'arrow').length).toBeGreaterThan(0);
    const mind = Object.values(buildTemplate('mindmap').pages[0]?.shapes ?? {});
    expect(mind.filter((s) => s.type === 'geo').length).toBe(6);
    expect(mind.filter((s) => s.type === 'arrow').length).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

describe('rendering', () => {
  it('shows a loading state before the list resolves, never a blank view', async () => {
    let release: () => void = () => {};
    const fs = new FakeFs(sample());
    fs.init = () => new Promise<void>((r) => (release = r));
    lib = mountLibrary(host, fs, { onOpen: () => {}, now: () => NOW });
    expect(q<HTMLElement>('.lib-skeleton').hidden).toBe(false);
    expect(q<HTMLElement>('.lib-grid').hidden).toBe(true);
    release();
    await lib.ready;
    expect(q<HTMLElement>('.lib-skeleton').hidden).toBe(true);
    expect(cardEls().length).toBe(3);
  });

  it('renders newest-modified first with title, relative time and tags', async () => {
    await mount(new FakeFs(sample()));
    expect(visibleTitles()).toEqual(['Beta sketch', 'charlie notes', 'Alpha plan']);
    const a = card('a');
    expect(q('.lib-time', a).textContent).toBe('3 hours ago');
    expect(Array.from(a.querySelectorAll('.lib-tag')).map((t) => t.textContent)).toEqual(['work', 'roadmap']);
    expect(q('.lib-count').textContent).toBe('3 boards');
  });

  it('gives cards accessible names', async () => {
    await mount(new FakeFs(sample()));
    expect(q('.lib-open', card('a')).getAttribute('aria-label')).toBe('Open Alpha plan');
    expect(q('.lib-star', card('a')).getAttribute('aria-label')).toBe('Favourite Alpha plan');
  });

  it('shows the empty state when there are no boards', async () => {
    await mount(new FakeFs([]));
    expect(q<HTMLElement>('.lib-empty').hidden).toBe(false);
    expect(q('.lib-empty').textContent).toContain('No boards yet');
    expect(cardEls().length).toBe(0);
  });

  it('opens a board on click', async () => {
    const onOpen = vi.fn();
    await mount(new FakeFs(sample()), onOpen);
    q<HTMLButtonElement>('.lib-open', card('a')).click();
    expect(onOpen).toHaveBeenCalledWith('a');
  });
});

describe('load failures', () => {
  it('permission error shows an error state, not an empty grid', async () => {
    const fs = new FakeFs(sample());
    fs.failures.set('list', new BoardFsError('permission', 'EACCES'));
    const onError = vi.fn();
    lib = mountLibrary(host, fs, { onOpen: () => {}, onError, now: () => NOW });
    await lib.ready;
    const err = q<HTMLElement>('.lib-error');
    expect(err.hidden).toBe(false);
    expect(err.dataset.kind).toBe('permission');
    expect(err.textContent?.toLowerCase()).toContain('denied');
    expect(err.textContent).toContain('Documents\\Whiteboards');
    expect(q<HTMLElement>('.lib-empty').hidden).toBe(true);
    expect(q<HTMLElement>('.lib-grid').hidden).toBe(true);
    expect(onError).toHaveBeenCalled();
  });

  it('not-found reads differently, and Try again recovers', async () => {
    const fs = new FakeFs(sample());
    fs.failures.set('init', new BoardFsError('not-found', 'ENOENT'));
    lib = mountLibrary(host, fs, { onOpen: () => {}, now: () => NOW });
    await lib.ready;
    expect(q('.lib-error').getAttribute('data-kind')).toBe('not-found');
    expect(q('.lib-error').textContent).toContain("wasn't found");
    fs.failures.clear();
    q<HTMLButtonElement>('.lib-error button').click();
    await flush();
    expect(q<HTMLElement>('.lib-error').hidden).toBe(true);
    expect(cardEls().length).toBe(3);
  });

  it('a non-BoardFsError rejection still ends in an error state', async () => {
    const fs = new FakeFs(sample());
    fs.failures.set('list', new Error('weird'));
    lib = mountLibrary(host, fs, { onOpen: () => {}, now: () => NOW });
    await lib.ready;
    expect(q<HTMLElement>('.lib-error').hidden).toBe(false);
    expect(q<HTMLElement>('.lib-skeleton').hidden).toBe(true);
  });
});

describe('search, sort, favourites filter', () => {
  it('filters as you type by title and by tag without rebuilding cards', async () => {
    await mount(new FakeFs(sample()));
    const before = cardEls();
    type('alpha');
    expect(visibleTitles()).toEqual(['Alpha plan']);
    type('art');
    expect(visibleTitles()).toEqual(['Beta sketch']);
    type('');
    expect(visibleTitles().length).toBe(3);
    // The same DOM nodes survive every keystroke.
    expect(cardEls().every((c, i) => c === before[i])).toBe(true);
  });

  it('shows a no-match state that can be cleared', async () => {
    await mount(new FakeFs(sample()));
    type('zzz');
    expect(q<HTMLElement>('.lib-empty').hidden).toBe(false);
    expect(q('.lib-empty').textContent).toContain('zzz');
    q<HTMLButtonElement>('.lib-empty button').click();
    expect(visibleTitles().length).toBe(3);
  });

  it('sorts by modified, created and title', async () => {
    await mount(new FakeFs(sample()));
    const sel = q<HTMLSelectElement>('select[aria-label="Sort boards"]');
    const choose = (v: string): void => {
      sel.value = v;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    choose('created');
    expect(visibleTitles()).toEqual(['Alpha plan', 'charlie notes', 'Beta sketch']);
    choose('title');
    expect(visibleTitles()).toEqual(['Alpha plan', 'Beta sketch', 'charlie notes']);
    choose('modified');
    expect(visibleTitles()).toEqual(['Beta sketch', 'charlie notes', 'Alpha plan']);
  });

  it('filters to favourites', async () => {
    await mount(new FakeFs(sample()));
    q<HTMLButtonElement>('.lib-fav-filter').click();
    expect(visibleTitles()).toEqual(['charlie notes']);
    q<HTMLButtonElement>('.lib-fav-filter').click();
    expect(visibleTitles().length).toBe(3);
  });
});

describe('favourite', () => {
  it('toggling calls through to fs and updates the card', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    const star = q<HTMLButtonElement>('.lib-star', card('a'));
    expect(star.getAttribute('aria-pressed')).toBe('false');
    star.click();
    await flush();
    expect(fs.calls).toContain('setFavourite');
    expect(fs.boards.find((b) => b.id === 'a')?.favourite).toBe(true);
    expect(star.getAttribute('aria-pressed')).toBe('true');
    star.click();
    await flush();
    expect(fs.boards.find((b) => b.id === 'a')?.favourite).toBe(false);
  });

  it('a failed toggle leaves the state unchanged and shows an error on the card', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    fs.failures.set('setFavourite', new BoardFsError('permission', 'nope'));
    const star = q<HTMLButtonElement>('.lib-star', card('a'));
    star.click();
    await flush();
    expect(star.getAttribute('aria-pressed')).toBe('false');
    expect(q<HTMLElement>('.lib-card-error', card('a')).hidden).toBe(false);
    expect(card('a').hasAttribute('aria-busy')).toBe(false);
  });
});

describe('rename', () => {
  function begin(id: string): HTMLInputElement {
    q<HTMLButtonElement>('[data-act="rename"]', card(id)).click();
    return q<HTMLInputElement>('.lib-rename', card(id));
  }

  it('Enter commits through fs.rename', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    const input = begin('a');
    expect(input.value).toBe('Alpha plan');
    input.value = '  Alpha v2 ';
    key(input, 'Enter');
    await flush();
    expect(fs.boards.find((b) => b.id === 'a')?.title).toBe('Alpha v2');
    expect(q('.lib-title', card('a')).textContent).toBe('Alpha v2');
    expect(card('a').querySelector('.lib-rename')).toBeNull();
    expect(fs.calls.filter((c) => c === 'rename').length).toBe(1);
  });

  it('Escape reverts without calling fs', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    const input = begin('a');
    input.value = 'Something else';
    key(input, 'Escape');
    await flush();
    expect(fs.calls).not.toContain('rename');
    expect(q('.lib-title', card('a')).textContent).toBe('Alpha plan');
    expect(card('a').querySelector('.lib-rename')).toBeNull();
  });

  it('an empty or unchanged name is a no-op', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    const input = begin('a');
    input.value = '   ';
    key(input, 'Enter');
    await flush();
    expect(fs.calls).not.toContain('rename');
    expect(q('.lib-title', card('a')).textContent).toBe('Alpha plan');
  });

  it('a failed rename reverts the title and reports on the card', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    fs.failures.set('rename', new BoardFsError('permission', 'locked'));
    const input = begin('a');
    input.value = 'New name';
    key(input, 'Enter');
    await flush();
    expect(q('.lib-title', card('a')).textContent).toBe('Alpha plan');
    expect(q<HTMLElement>('.lib-card-error', card('a')).hidden).toBe(false);
  });

  it('F2 starts renaming from the keyboard', async () => {
    await mount(new FakeFs(sample()));
    key(q('.lib-open', card('a')), 'F2');
    expect(card('a').querySelector('.lib-rename')).not.toBeNull();
  });
});

describe('duplicate', () => {
  it('adds the copy to the grid', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    q<HTMLButtonElement>('[data-act="duplicate"]', card('a')).click();
    await flush();
    expect(fs.calls).toContain('duplicate');
    expect(visibleTitles()).toContain('Alpha plan copy');
    expect(cardEls().length).toBe(4);
  });
});

describe('trash, restore, purge', () => {
  const trashBtn = (id: string): HTMLButtonElement => q('[data-act="trash"]', card(id));
  const showTrash = (): void => {
    q<HTMLButtonElement>('.lib-tabs .lib-tab:nth-child(2)').click();
  };

  it('moves a board to the trash view and restore brings it back', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    trashBtn('a').click();
    await flush();
    expect(fs.calls).toContain('trash');
    expect(visibleTitles()).not.toContain('Alpha plan');
    expect(q('.lib-tabs').textContent).toContain('Trash (1)');

    showTrash();
    expect(visibleTitles()).toEqual(['Alpha plan']);

    q<HTMLButtonElement>('[data-act="restore"]', card('a')).click();
    await flush();
    expect(fs.calls).toContain('restore');
    expect(q('.lib-empty').textContent).toContain('Trash is empty');

    q<HTMLButtonElement>('.lib-tabs .lib-tab:nth-child(1)').click();
    expect(visibleTitles()).toContain('Alpha plan');
  });

  it('Delete key moves the focused card to trash, and Undo restores it', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    key(q('.lib-open', card('b')), 'Delete');
    await flush();
    expect(fs.trashed.map((b) => b.id)).toEqual(['b']);
    q<HTMLButtonElement>('.lib-notice .lib-link:not([hidden])').click();
    await flush();
    expect(fs.trashed.length).toBe(0);
    expect(visibleTitles()).toContain('Beta sketch');
  });

  it('a failed trash keeps the board and shows an error', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    fs.failures.set('trash', new BoardFsError('permission', 'locked'));
    trashBtn('a').click();
    await flush();
    expect(visibleTitles()).toContain('Alpha plan');
    expect(q<HTMLElement>('.lib-card-error', card('a')).hidden).toBe(false);
  });

  describe('purge', () => {
    async function inTrash(): Promise<FakeFs> {
      const fs = new FakeFs(sample());
      fs.trashed = [meta('t', 'Old draft')];
      await mount(fs);
      showTrash();
      return fs;
    }
    const dialog = (): HTMLElement => q('.lib-dialog-backdrop');

    it('a single click only asks, naming the board; nothing is purged', async () => {
      const fs = await inTrash();
      expect(dialog().hidden).toBe(true);
      q<HTMLButtonElement>('[data-act="purge"]', card('t')).click();
      await flush();
      expect(dialog().hidden).toBe(false);
      expect(dialog().textContent).toContain('Old draft');
      expect(dialog().textContent?.toLowerCase()).toContain('cannot be undone');
      expect(fs.calls).not.toContain('purge');
      expect(fs.trashed.length).toBe(1);
    });

    it('focus starts on Cancel, and Cancel and Escape both abort', async () => {
      const fs = await inTrash();
      q<HTMLButtonElement>('[data-act="purge"]', card('t')).click();
      expect(document.activeElement?.textContent).toBe('Cancel');
      q<HTMLButtonElement>('.lib-dialog-actions .lib-btn:first-child').click();
      expect(dialog().hidden).toBe(true);

      q<HTMLButtonElement>('[data-act="purge"]', card('t')).click();
      key(dialog(), 'Escape');
      expect(dialog().hidden).toBe(true);
      await flush();
      expect(fs.calls).not.toContain('purge');
      expect(cardEls().length).toBe(1);
    });

    it('only the explicit confirm button purges', async () => {
      const fs = await inTrash();
      q<HTMLButtonElement>('[data-act="purge"]', card('t')).click();
      q<HTMLButtonElement>('.lib-dialog .lib-danger').click();
      await flush();
      expect(fs.calls.filter((c) => c === 'purge').length).toBe(1);
      expect(fs.trashed.length).toBe(0);
      expect(dialog().hidden).toBe(true);
      expect(cardEls().length).toBe(0);
    });

    it('a failed purge closes the dialog and reports on the card', async () => {
      const fs = await inTrash();
      fs.failures.set('purge', new BoardFsError('permission', 'locked'));
      q<HTMLButtonElement>('[data-act="purge"]', card('t')).click();
      q<HTMLButtonElement>('.lib-dialog .lib-danger').click();
      await flush();
      expect(dialog().hidden).toBe(true);
      expect(cardEls().length).toBe(1);
      expect(q<HTMLElement>('.lib-card-error', card('t')).hidden).toBe(false);
    });
  });
});

describe('new board', () => {
  it('creates from the chosen template and opens it', async () => {
    const fs = new FakeFs(sample());
    const create = vi.spyOn(fs, 'create');
    const onOpen = vi.fn();
    await mount(fs, onOpen);
    const sel = q<HTMLSelectElement>('select[aria-label="Template for new board"]');
    sel.value = 'kanban';
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    // Boards must be named at creation, so the dialog comes first.
    const input = q<HTMLInputElement>('.lib-dialog-input');
    expect(input).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    input.value = 'Sprint 14';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    q<HTMLButtonElement>('.lib-dialog-actions .lib-primary').click();
    await flush();
    const [title, doc] = create.mock.calls[0] as [string, Doc];
    expect(title).toBe('Sprint 14');
    expect(Object.values(doc.pages[0]?.shapes ?? {}).filter((s) => s.type === 'frame').length).toBe(3);
    expect(onOpen).toHaveBeenCalledWith('new1');
  });

  it('a failed create shows an error and re-enables the button', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    fs.failures.set('create', new BoardFsError('disk-full', 'full'));
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const input = q<HTMLInputElement>('.lib-dialog-input');
    input.value = 'Doomed board';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    q<HTMLButtonElement>('.lib-dialog-actions .lib-primary').click();
    await flush();
    expect(q('.lib-notice').textContent).toContain('disk is full');
    expect(q<HTMLButtonElement>('.lib-new .lib-primary').disabled).toBe(false);
  });
});

describe('keyboard', () => {
  it('arrow keys move focus between cards', async () => {
    await mount(new FakeFs(sample()));
    // Order: b, c, a
    const open = (id: string): HTMLElement => q('.lib-open', card(id));
    open('b').focus();
    key(open('b'), 'ArrowRight');
    expect(document.activeElement).toBe(open('c'));
    key(open('c'), 'ArrowRight');
    expect(document.activeElement).toBe(open('a'));
    key(open('a'), 'ArrowLeft');
    expect(document.activeElement).toBe(open('c'));
    key(open('c'), 'End');
    expect(document.activeElement).toBe(open('a'));
    key(open('a'), 'Home');
    expect(document.activeElement).toBe(open('b'));
  });

  it('skips cards hidden by search', async () => {
    await mount(new FakeFs(sample()));
    type('a'); // matches all three ("Alpha", "Beta", "charlie"? yes: charlie has a)
    type('plan');
    const open = q('.lib-open', card('a'));
    open.focus();
    key(open, 'ArrowRight');
    expect(document.activeElement).toBe(open);
  });

  it('uses a roving tabindex so 500 cards are not 500 tab stops', async () => {
    await mount(new FakeFs(sample()));
    q<HTMLElement>('.lib-open', card('c')).focus();
    const stops = Array.from(host.querySelectorAll<HTMLElement>('.lib-card button')).filter((b) => b.tabIndex === 0);
    expect(stops.length).toBeGreaterThan(0);
    expect(stops.every((b) => card('c').contains(b))).toBe(true);
  });
});

describe('thumbnails', () => {
  it('requests a thumbnail per card and revokes blob URLs when the card goes away', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    expect(fs.thumbCalls).toBe(3);
    expect(q<HTMLImageElement>('.lib-thumb-img', card('a')).getAttribute('src')).toBe('blob:fake/a');

    q<HTMLButtonElement>('[data-act="trash"]', card('a')).click();
    await flush();
    expect(revoke).toHaveBeenCalledWith('blob:fake/a');
  });

  it('revokes every outstanding URL on destroy', async () => {
    await mount(new FakeFs(sample()));
    lib?.destroy();
    lib = null;
    expect(revoke).toHaveBeenCalledWith('blob:fake/a');
    expect(revoke).toHaveBeenCalledWith('blob:fake/b');
    expect(revoke).toHaveBeenCalledWith('blob:fake/c');
    expect(host.querySelector('.lib')).toBeNull();
  });

  it('revokes a URL that arrives after its card was destroyed', async () => {
    const fs = new FakeFs(sample());
    let resolveThumb: (u: string | null) => void = () => {};
    fs.thumbUrl = () => new Promise<string | null>((r) => (resolveThumb = r));
    lib = mountLibrary(host, fs, { onOpen: () => {}, now: () => NOW });
    await lib.ready;
    await flush();
    lib.destroy();
    lib = null;
    resolveThumb('blob:late');
    await flush();
    expect(revoke).toHaveBeenCalledWith('blob:late');
  });

  it('a failing thumbnail load leaves the placeholder and no unhandled rejection', async () => {
    const fs = new FakeFs(sample());
    fs.failures.set('thumbUrl', new BoardFsError('permission', 'no'));
    await mount(fs);
    expect(cardEls().length).toBe(3);
    expect(q('.lib-thumb', card('a')).classList.contains('is-loading')).toBe(false);
  });

  it('limits concurrent thumbnail loads', async () => {
    const many = Array.from({ length: 30 }, (_, i) => meta(`m${i}`, `Board ${i}`, { modifiedAt: i }));
    const fs = new FakeFs(many);
    let inFlight = 0;
    let peak = 0;
    fs.thumbUrl = async (): Promise<string | null> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return null;
    };
    lib = mountLibrary(host, fs, { onOpen: () => {}, now: () => NOW });
    await lib.ready;
    await new Promise((r) => setTimeout(r, 80));
    expect(peak).toBeLessThanOrEqual(6);
    expect(peak).toBeGreaterThan(0);
  });
});

describe('refresh', () => {
  it('picks up changes made outside the view', async () => {
    const fs = new FakeFs(sample());
    const handle = await mount(fs);
    fs.boards.unshift(meta('z', 'Zulu', { modifiedAt: NOW }));
    await handle.refresh();
    expect(visibleTitles()[0]).toBe('Zulu');
  });

  it('a failed refresh after a good load keeps the grid and shows a notice', async () => {
    const fs = new FakeFs(sample());
    const handle = await mount(fs);
    fs.failures.set('list', new BoardFsError('permission', 'x'));
    await handle.refresh();
    expect(cardEls().length).toBe(3);
    expect(q<HTMLElement>('.lib-notice').hidden).toBe(false);
  });
});

describe('naming a board at creation', () => {
  it('refuses an empty name', async () => {
    const fs = new FakeFs(sample());
    const create = vi.spyOn(fs, 'create');
    await mount(fs);
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const input = q<HTMLInputElement>('.lib-dialog-input');
    input.value = '   ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const ok = q<HTMLButtonElement>('.lib-dialog-actions .lib-primary');
    expect(ok.disabled).toBe(true);
    ok.click();
    await flush();
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses characters Windows will not accept in a filename', async () => {
    const fs = new FakeFs(sample());
    await mount(fs);
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const input = q<HTMLInputElement>('.lib-dialog-input');
    input.value = 'Q1/Q2 plan';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(q<HTMLButtonElement>('.lib-dialog-actions .lib-primary').disabled).toBe(true);
    expect(q('.lib-dialog-hint').textContent).toContain('cannot contain');
  });

  it('warns about a duplicate name but still allows it', async () => {
    const fs = new FakeFs(sample());
    const create = vi.spyOn(fs, 'create');
    await mount(fs);
    const existing = (await fs.list())[0]!.title;
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const input = q<HTMLInputElement>('.lib-dialog-input');
    input.value = existing;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const ok = q<HTMLButtonElement>('.lib-dialog-actions .lib-primary');
    expect(q('.lib-dialog-hint').textContent).toContain('already have a board');
    expect(ok.disabled).toBe(false);
    ok.click();
    await flush();
    expect(create).toHaveBeenCalled();
  });

  it('cancelling creates nothing', async () => {
    const fs = new FakeFs(sample());
    const create = vi.spyOn(fs, 'create');
    await mount(fs);
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.lib-dialog-actions .lib-btn'));
    const cancel = buttons.find((b) => b.textContent === 'Cancel');
    cancel?.click();
    await flush();
    expect(create).not.toHaveBeenCalled();
    expect(q<HTMLElement>('.lib-dialog-backdrop').hidden).toBe(true);
  });

  it('trims surrounding whitespace from the name', async () => {
    const fs = new FakeFs(sample());
    const create = vi.spyOn(fs, 'create');
    await mount(fs);
    q<HTMLButtonElement>('.lib-new .lib-primary').click();
    await flush();
    const input = q<HTMLInputElement>('.lib-dialog-input');
    input.value = '  Retro  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    q<HTMLButtonElement>('.lib-dialog-actions .lib-primary').click();
    await flush();
    expect((create.mock.calls[0] as [string, unknown])[0]).toBe('Retro');
  });
});

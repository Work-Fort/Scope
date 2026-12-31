// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';
import type { SharedFiles, SharedItem } from './api';
import { itemLabel, listLabel, nameParts, sizeLabel } from './size';

const app = vi.hoisted(() => ({
  getFiles: vi.fn(), fitShareFiles: vi.fn(), addFiles: vi.fn(), addFolder: vi.fn(), removeItem: vi.fn(), saveFiles: vi.fn(), cancelFiles: vi.fn(),
}));
vi.mock('./api', () => ({ ...app, FILES_CHANGED: 'workfort:share-files' }));
vi.stubGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
});
const { default: ShareFilesWindow } = await import('./share-files-window');

const FOLDER: SharedItem = { id: 'bfolder_1', name: 'Product photos', folder: true, files: 48, bytes: 31e6 };
const LOGO: SharedItem = { id: 'bfile_1', name: 'logo.png', folder: false, files: 1, bytes: 84_000 };
const EMPTY: SharedFiles = { tab: 'tab_1', agent: 'sales-helper', origins: ['https://shop.example'], any: false, sharing: false, items: [] };
const FILLED: SharedFiles = { ...EMPTY, items: [FOLDER, LOGO] };

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((done) => setTimeout(done));
  flush();
};
const text = (selector: string) => document.querySelector(selector)?.textContent?.trim();
const texts = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.textContent!.trim());
type Pressable = HTMLElement & { disabled: boolean };
const button = (name: string) => [...document.querySelectorAll<Pressable>('void-button')]
  .find((b) => b.textContent!.trim() === name || b.getAttribute('aria-label') === name)!;
const press = async (name: string) => {
  button(name).dispatchEvent(new CustomEvent('void-click', { bubbles: true, cancelable: true }));
  await settle();
};
const choose = async (value: string) => {
  document.querySelector('void-radio-group')!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
  await settle();
};
const changeTo = async (next: SharedFiles | null) => {
  app.getFiles.mockResolvedValue(next);
  window.dispatchEvent(new CustomEvent('workfort:share-files'));
  await settle();
};

describe('ShareFilesWindow', () => {
  let dispose = () => {};
  const open = async (files: SharedFiles) => {
    app.getFiles.mockResolvedValue(files);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <ShareFilesWindow />, root);
    await settle();
  };
  beforeEach(() => {
    for (const f of Object.values(app)) f.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    dispose();
    document.body.innerHTML = '';
  });

  it('starts with the add buttons only, and nothing to share', async () => {
    await open(EMPTY);
    expect(text('h1')).toBe('Share files with sales-helper');
    expect(text('.share-files__lead')).toBe('The agent can upload these files in the tab you share, until you stop sharing it.');
    expect(texts('h2')).toEqual(['Files and folders', 'Where can the agent upload them?']);
    expect(document.querySelector('.share-files__list')).toBeNull();
    expect(texts('void-button')).toEqual(['Add files', 'Add folder', 'Cancel', 'Share files']);
    expect(texts('void-radio')).toEqual(['Only on shop.example', 'On any website']);
    expect(button('Share files').disabled).toBe(true);
    await press('Share files');
    expect(app.saveFiles).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('—');
  });

  it('says "an agent" when the name is unknown, and names every website', async () => {
    await open({ ...EMPTY, agent: '', origins: ['https://shop.example', 'https://pay.example'] });
    expect(text('h1')).toBe('Share files with an agent');
    expect(texts('void-radio')[0]).toBe('Only on shop.example and pay.example');
  });

  it('lists what the user adds, and shares it only at the end', async () => {
    await open(EMPTY);
    app.addFolder.mockResolvedValue({ ...EMPTY, items: [FOLDER] });
    await press('Add folder');
    app.addFiles.mockResolvedValue(FILLED);
    await press('Add files');
    expect(app.addFolder).toHaveBeenCalledWith('tab_1');
    expect(text('h2')).toBe('Files and folders 2');
    expect(texts('.share-files__name')).toEqual(['Product photos', 'logo.png']);
    expect(texts('.share-files__size')).toEqual(['48 files, 31 MB', '84 KB']);
    expect([...document.querySelectorAll('.share-files__item > svg')].map((s) => s.getAttribute('data-icon'))).toEqual(['folder', 'file']);
    expect(document.querySelector('.share-files__name')!.getAttribute('title')).toBe('Product photos');
    expect(app.saveFiles).not.toHaveBeenCalled();
    app.removeItem.mockResolvedValue({ ...EMPTY, items: [LOGO] });
    await press('Remove Product photos');
    expect(app.removeItem).toHaveBeenCalledWith('tab_1', 'bfolder_1');
    expect(text('h2')).toBe('Files and folders 1');
    expect(texts('.share-files__name')).toEqual(['logo.png']);
    await press('Share files');
    expect(app.saveFiles).toHaveBeenCalledWith('tab_1', false);
  });

  it('shares with every website only when the user says so', async () => {
    await open(FILLED);
    await choose('any');
    await press('Share files');
    expect(app.saveFiles).toHaveBeenCalledWith('tab_1', true);
  });

  it('can save an empty list when files were shared', async () => {
    await open({ ...FILLED, sharing: true, any: true });
    app.removeItem.mockResolvedValue({ ...EMPTY, sharing: true, any: true });
    await press('Remove logo.png');
    expect(document.querySelector('.share-files__list')).toBeNull();
    expect(button('Share files')).toBeUndefined();
    expect(button('Save').disabled).toBe(false);
    await press('Save');
    expect(app.saveFiles).toHaveBeenCalledWith('tab_1', true);
  });

  it('cancels', async () => {
    await open(FILLED);
    await press('Cancel');
    expect(app.cancelFiles).toHaveBeenCalledWith('tab_1');
    expect(app.saveFiles).not.toHaveBeenCalled();
  });

  it("does one thing at a time, and says when it didn't work", async () => {
    await open(FILLED);
    let fail = (_: Error) => {};
    app.addFiles.mockReturnValue(new Promise((_, no) => { fail = no; }));
    await press('Add files');
    expect(['Add files', 'Add folder', 'Remove logo.png', 'Cancel', 'Share files'].map((b) => button(b).disabled)).toEqual([true, true, true, true, true]);
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    fail(new Error('no'));
    await settle();
    expect(text('.share-files__failed')).toBe('Something went wrong.');
    expect(button('Share files').disabled).toBe(false);
  });

  it('keeps the choice when another agent comes, and not when it is another tab', async () => {
    await open(FILLED);
    await choose('any');
    await changeTo({ ...FILLED, agent: 'pcb-designer' });
    expect(text('h1')).toBe('Share files with pcb-designer');
    await press('Share files');
    expect(app.saveFiles).toHaveBeenLastCalledWith('tab_1', true);
    await changeTo({ ...FILLED, tab: 'tab_2' });
    await press('Share files');
    expect(app.saveFiles).toHaveBeenLastCalledWith('tab_2', false);
  });
});

it('writes sizes as people read them', () => {
  expect([0, 1, 84_000, 999_499, 999_500, 1_234_567, 9_960_000, 31e6, 4.2e9, 2e12].map(sizeLabel))
    .toEqual(['0 KB', '1 KB', '84 KB', '999 KB', '1 MB', '1.2 MB', '10 MB', '31 MB', '4.2 GB', '2 TB']);
  expect(itemLabel({ ...FOLDER, files: 1 })).toBe('1 file, 31 MB');
  expect(itemLabel({ ...FOLDER, files: 0, bytes: 0 })).toBe('0 files, 0 KB');
  expect(listLabel(['a', 'b', 'c'])).toBe('a, b and c');
});

it('keeps the ending of a name apart, without breaking letters up', () => {
  expect(nameParts('')).toEqual(['', '']);
  expect(nameParts('logo.png')).toEqual(['', 'logo.png']);
  expect(nameParts('a-long-name.pdf')).toEqual(['a-lon', 'g-name.pdf']);
  expect(nameParts('photo 👩‍👩‍👧23456.pdf')).toEqual(['photo ', '👩‍👩‍👧23456.pdf']);
});

// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';

const app = vi.hoisted(() => ({ enroll: vi.fn(), waitForEnrollment: vi.fn(), closeEnrollWindow: vi.fn() }));
vi.mock('./api', () => app);
const { default: EnrollWindow } = await import('./enroll-window');

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((done) => setTimeout(done));
  flush();
};
const buttons = () => [...document.querySelectorAll<HTMLElement & { disabled: boolean }>('void-button')];
const press = async (name: string) => {
  buttons().find((b) => b.textContent!.trim() === name)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
  await settle();
};
const field = () => document.querySelector<HTMLElement & { error: string }>('[data-field=code]');
const type = async (value: string) => {
  field()!.querySelector('void-input')!.dispatchEvent(new CustomEvent('void-input', { bubbles: true, detail: { value } }));
  await settle();
};
const choose = async (id: string) => {
  const select = document.querySelector('select')!;
  select.value = id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
};
const problem = () => document.querySelector('[role=alert]')!.textContent;
const status = () => document.querySelector('[role=status]')!.textContent;

describe('EnrollWindow', () => {
  let dispose: () => void;
  beforeEach(async () => {
    for (const f of Object.values(app)) f.mockReset();
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <EnrollWindow forts={[{ id: 'home', name: 'Home Fort' }, { id: 'work', name: 'Work' }]} />, root);
    await settle();
  });
  afterEach(() => {
    dispose();
    document.body.replaceChildren();
  });

  it('enrolls in the chosen Fort, and closes', async () => {
    app.enroll.mockResolvedValue({ result: 'enrolled' });
    expect(document.body.textContent).toContain('Home Fort gets full control of this computer until it releases it.');
    await choose('work');
    expect(document.body.textContent).toContain('Work gets full control of this computer until it releases it.');
    expect(field()).toBeNull();
    await press('Enroll');
    expect(app.enroll.mock.calls).toEqual([['work', '']]);
    expect(app.closeEnrollWindow).toHaveBeenCalledTimes(1);
  });

  it('asks for a code only where the user may not enroll', async () => {
    app.enroll.mockResolvedValueOnce({ result: 'needs_code' }).mockResolvedValueOnce({ result: 'bad_code' }).mockResolvedValueOnce({ result: 'no_password' });
    await press('Enroll');
    expect([problem(), field()!.error]).toEqual(['', '']);
    await press('Enroll');
    expect([app.enroll.mock.calls.length, field()!.error]).toEqual([1, 'Enter the code.']);
    await type(' 7K3M-9QWX-2RTB ');
    await press('Enroll');
    expect(app.enroll).toHaveBeenLastCalledWith('home', '7K3M-9QWX-2RTB');
    expect([problem(), field()!.error]).toEqual(['', "This code doesn't work. Check it, or ask for a new one."]);
    await type('7K3M9QWX2RTC');
    expect(field()!.error).toBe('');
    await press('Enroll');
    expect(problem()).toBe('Not enrolled. The admin password is needed.');
    expect(field()!.querySelector<HTMLElement & { value: string }>('void-input')!.value).toBe('7K3M9QWX2RTC');
    await choose('work');
    expect([field(), problem()]).toEqual([null, '']);
  });

  it('offers to try again without a connection', async () => {
    app.enroll.mockResolvedValue({ result: 'unreachable' });
    await press('Enroll');
    expect(problem()).toBe("Can't connect to Home Fort.");
    expect(buttons().map((b) => b.textContent!.trim())).toEqual(['Cancel', 'Try again']);
    await press('Try again');
    expect(app.enroll).toHaveBeenCalledTimes(2);
  });

  it('says "Checking…" until the end is known', async () => {
    let end: (r: { result: string }) => void = () => {};
    app.enroll.mockResolvedValue({ result: 'checking' });
    app.waitForEnrollment.mockReturnValue(new Promise((done) => { end = done; }));
    await press('Enroll');
    expect([status(), problem(), buttons().at(-1)!.disabled]).toEqual(['Checking…', '', true]);
    expect(app.closeEnrollWindow).not.toHaveBeenCalled();
    expect(buttons()[0]!.textContent!.trim()).toBe('Close'); // it can't be called off any more
    end({ result: 'enrolled' });
    await settle();
    expect(app.closeEnrollWindow).toHaveBeenCalledTimes(1);
  });

  it('says when it fails, and can be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app.enroll.mockRejectedValue(new Error('no'));
    await press('Enroll');
    expect([problem(), buttons().at(-1)!.disabled]).toEqual(['That did not work. Try again.', false]);
  });
});

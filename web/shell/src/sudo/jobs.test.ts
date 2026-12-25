// SPDX-License-Identifier: Apache-2.0
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import type { SudoJobItem } from './api';
import { findJobs, readJobs } from './jobs';

const hash = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
const OFF = JSON.stringify({ key_id: 'k', algorithm: 'a', statement: 'AQ==', signature: 'AQ==' });

const state = (over: object = {}) =>
  JSON.stringify({
    machine_id: 'srv-1', job_name: 'deploy', enabled: true, nonce: 'n1', updated_at: '2026-12-25T09:00:00Z',
    description: 'Deploys', ...over,
  });
const run = (over: object = {}) => ({
  id: 'r1', machine_id: 'srv-1', job_name: 'deploy', requester: 'bot', inputs: [{ name: 'service', value: 'web' }],
  started_at: '2026-12-25T08:00:00Z', finished_at: '2026-12-25T08:01:00Z', result: 'completed', exit_code: 0, ...over,
});
const item = (fields: SudoJobItem['fields'] = {}): SudoJobItem => ({
  item: 'wi_7',
  fields: { machine_id: 'srv-1', job_name: 'deploy', fixed_job_state: state(), ...fields },
});
const one = async (fields: SudoJobItem['fields']) => (await readJobs([item(fields)], []))[0];

describe('fixed jobs', () => {
  it('are off only when the machine says so, and unknown without a report', async () => {
    expect(await one({})).toMatchObject({ state: 'on', nonce: 'n1', waiting: false, refused: '', description: 'Deploys' });
    // ProtoJSON leaves out false.
    expect((await one({ fixed_job_state: state({ enabled: undefined }) })).state).toBe('off');
    for (const bad of [undefined, '', '{}', 'x', '[]', state({ machine_id: '' })]) {
      expect(await one({ fixed_job_state: bad })).toMatchObject({ state: 'unknown', nonce: '', name: 'deploy' });
    }
  });

  it('wait for the machine after an Off was sent, and stay on', async () => {
    expect(await one({ fixed_job_off: OFF })).toMatchObject({ state: 'on', waiting: true });
    expect(await one({ fixed_job_off: OFF, fixed_job_off_seen: hash('earlier'), fixed_job_off_refused: 'old' }))
      .toMatchObject({ waiting: true, refused: '' });
    expect(await one({ fixed_job_off: OFF, fixed_job_off_seen: hash(OFF), fixed_job_off_refused: 'no such device' }))
      .toMatchObject({ state: 'on', waiting: false, refused: 'no such device' });
    // Something that isn't an Off doesn't block the button.
    expect((await one({ fixed_job_off: 'x' })).waiting).toBe(false);
    const off = state({ enabled: false });
    expect(await one({ fixed_job_state: off, fixed_job_off: OFF })).toMatchObject({ state: 'off', waiting: false });
  });

  it('never go back to an older report', async () => {
    const newer = await readJobs([item({ fixed_job_state: state({ enabled: false, nonce: 'n2', updated_at: '2026-12-25T10:00:00Z' }) })], []);
    expect((await readJobs([item()], newer))[0]).toMatchObject({ state: 'off', nonce: 'n2' });
    // Another job in the same item is not the same job.
    const other = item({ fixed_job_state: state({ job_name: 'other' }) });
    expect((await readJobs([other], newer))[0]).toMatchObject({ name: 'other', state: 'on', nonce: 'n1' });
  });

  it('tell how each run ended, and never call an unknown end a success', async () => {
    const cases: [object, string, string][] = [
      [{}, 'Succeeded', 'success'],
      [{ exit_code: 3 }, 'Failed with exit code 3', 'error'],
      [{ exit_code: undefined }, 'Ended, exit code unknown', 'warning'],
      [{ result: undefined, exit_code: undefined, finished_at: undefined }, 'Running', 'info'],
      [{ result: 'timed_out', exit_code: undefined }, 'Stopped at its time limit', 'error'],
      [{ result: 'unknown', exit_code: undefined }, 'Outcome unknown', 'warning'],
      [{ result: 'something_new', exit_code: 0 }, 'Outcome unknown', 'warning'],
    ];
    const text = JSON.stringify(cases.map(([over], i) => run({ id: `r${i}`, ...over })));
    const { runs } = await one({ fixed_job_runs: text });
    expect(runs.map((r) => [r.outcome, r.tone])).toEqual(cases.map(([, ...rest]) => rest));
    expect(runs[0]).toMatchObject({ requester: 'bot', inputs: [{ name: 'service', value: 'web' }], startedAt: Date.UTC(2026, 11, 25, 8) });
    expect((await one({ fixed_job_runs: JSON.stringify([run({ job_name: 'other' })]) })).runs).toEqual([]);
    expect((await one({ fixed_job_runs: '{"a"' })).runs).toEqual([]);
  });

  it('are sorted by machine and found by any part', async () => {
    const jobs = await readJobs(
      [['srv-2', 'a'], ['srv-1', 'b'], ['srv-1', 'a']].map(([machine_id, job_name], i) => ({
        item: `wi_${i}`,
        fields: { fixed_job_state: state({ machine_id, job_name }) },
      })),
      [],
    );
    expect(jobs.map((j) => `${j.machine} ${j.name}`)).toEqual(['srv-1 a', 'srv-1 b', 'srv-2 a']);
    expect(findJobs(jobs, 'SRV-1 b').map((j) => j.item)).toEqual(['wi_1']);
    expect(findJobs(jobs, ' ')).toHaveLength(3);
  });
});

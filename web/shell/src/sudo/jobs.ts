// SPDX-License-Identifier: Apache-2.0
/**
 * Reads the fixed jobs of other machines from the fields of their items in Flow
 * (`go/scope/internal/sudoapprover/flow.go` names them). None of it is signed: it is
 * shown as the machine's last report. A job counts as off only when the machine
 * says so, never because an Off was sent.
 */
import type { Timestamp } from '@bufbuild/protobuf/wkt';
import { ApprovalSignatureSchema, FixedJobRunSchema, FixedJobStateSchema } from '@workfort/proto';
import type { FixedJobRun } from '@workfort/proto';
import { decodeWire } from '../lib/wire';
import type { SudoJobItem } from './api';

export interface JobRun {
  id: string;
  requester: string;
  inputs: { name: string; value: string }[];
  startedAt: number | null;
  finishedAt: number | null;
  outcome: string;
  tone: 'success' | 'error' | 'warning' | 'info';
}

export interface Job {
  item: string;
  machine: string;
  name: string;
  description: string;
  /** `unknown` without a readable state; it can't be switched off then. */
  state: 'on' | 'off' | 'unknown';
  nonce: string;
  updatedAt: number;
  /** An Off is in Flow and the machine hasn't dealt with it yet. */
  waiting: boolean;
  /** Why the machine didn't take the last Off, as Flow tells it. */
  refused: string;
  /** Newest first. */
  runs: JobRun[];
}

/** Characters of the machine's reason that are shown. */
const MAX_REASON = 300;

const millis = (t: Timestamp | undefined): number | null =>
  t ? Number(t.seconds) * 1000 + Math.floor(t.nanos / 1e6) : null;

/** Only "completed" with 0 is a success, and an unknown word never passes for an end that is known. */
function outcome(run: FixedJobRun): Pick<JobRun, 'outcome' | 'tone'> {
  if (!run.result) return { outcome: 'Running', tone: 'info' };
  if (run.result === 'timed_out') return { outcome: 'Stopped at its time limit', tone: 'error' };
  if (run.result !== 'completed') return { outcome: 'Outcome unknown', tone: 'warning' };
  if (run.exitCode === undefined) return { outcome: 'Ended, exit code unknown', tone: 'warning' };
  if (run.exitCode === 0) return { outcome: 'Succeeded', tone: 'success' };
  return { outcome: `Failed with exit code ${run.exitCode}`, tone: 'error' };
}

function readRuns(text: string | undefined, machine: string, name: string): JobRun[] {
  try {
    const all: unknown = JSON.parse(text ?? '[]');
    if (!Array.isArray(all)) return [];
    return all
      .map((raw) => decodeWire(FixedJobRunSchema, raw))
      .filter((r) => r.machineId === machine && r.jobName === name)
      .map((r) => ({
        id: r.id,
        requester: r.requester,
        inputs: r.inputs.map((i) => ({ name: i.name, value: i.value })),
        startedAt: millis(r.startedAt),
        finishedAt: r.result ? millis(r.finishedAt) : null,
        ...outcome(r),
      }));
  } catch {
    return [];
  }
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isSigned(text: string): boolean {
  try {
    return decodeWire(ApprovalSignatureSchema, JSON.parse(text)).keyId !== '';
  } catch {
    return false;
  }
}

/** `before`: what was shown, so that an older report never replaces a newer one. */
async function readJob({ item, fields }: SudoJobItem, before: Job | undefined): Promise<Job> {
  const job: Job = {
    item,
    machine: fields.machine_id ?? '',
    name: fields.job_name ?? '',
    description: '',
    state: 'unknown',
    nonce: '',
    updatedAt: 0,
    waiting: false,
    refused: '',
    runs: [],
  };
  try {
    const state = decodeWire(FixedJobStateSchema, JSON.parse(fields.fixed_job_state ?? ''));
    // What is shown is also what gets signed, so it comes from one place.
    if (state.machineId && state.jobName) {
      job.machine = state.machineId;
      job.name = state.jobName;
      job.description = state.description;
      job.state = state.enabled ? 'on' : 'off';
      job.nonce = state.nonce;
      job.updatedAt = millis(state.updatedAt) ?? 0;
    }
  } catch {
    // Unknown.
  }
  if (before && before.machine === job.machine && before.name === job.name && before.updatedAt > job.updatedAt) {
    job.description = before.description;
    job.state = before.state;
    job.nonce = before.nonce;
    job.updatedAt = before.updatedAt;
  }
  job.runs = readRuns(fields.fixed_job_runs, job.machine, job.name);
  const off = fields.fixed_job_off;
  if (job.state === 'on' && off) {
    const seen = (await sha256(off)) === fields.fixed_job_off_seen;
    job.waiting = !seen && isSigned(off);
    if (seen) job.refused = [...(fields.fixed_job_off_refused ?? '')].slice(0, MAX_REASON).join('');
  }
  return job;
}

/** All jobs, by machine and name. */
export async function readJobs(items: SudoJobItem[], before: Job[]): Promise<Job[]> {
  const jobs = await Promise.all(items.map((i) => readJob(i, before.find((b) => b.item === i.item))));
  return jobs.sort((a, b) => a.machine.localeCompare(b.machine) || a.name.localeCompare(b.name) || a.item.localeCompare(b.item));
}

/** Those that `query` is in: the machine, the name or the description. */
export function findJobs(jobs: Job[], query: string): Job[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return jobs.filter((j) => {
    const text = `${j.machine} ${j.name} ${j.description}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

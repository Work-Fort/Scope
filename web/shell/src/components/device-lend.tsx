// SPDX-License-Identifier: Apache-2.0
/** Picks the one agent that may use a device without a lasting ID, such as a shared browser tab, for as long as it is shared. */
import { Show, createEffect, createMemo, createSignal, onCleanup, type Component } from 'solid-js';
import { Banner, Button, Choice, Search } from '../access/parts';
import type { GranteeInfo } from '../lib/device-grants';
import { findTargets, loadAgents, nameOf } from '../lib/lending';
import { lendDevice, type DeviceBridgeDevice } from '../lib/mobile';
import { addToast } from '../stores/toasts';
import { ActionList, countCaption, Frame, reason, SHOWN, type Loaded } from './device-access';

const UNTIL_ENDED = '';
/** In seconds. */
const TIMES = [
  { value: UNTIL_ENDED, label: 'Until I disconnect' },
  { value: '3600', label: '1 hour' },
  { value: '14400', label: '4 hours' },
  { value: '86400', label: '1 day' },
];

interface LendTarget extends GranteeInfo { vmId: string }

export const LendDeviceDialog: Component<{ device: DeviceBridgeDevice; onClose: () => void }> = (props) => {
  const stop = new AbortController();
  onCleanup(() => stop.abort());
  const [agents, setAgents] = createSignal<Loaded<LendTarget[]>>({ state: 'loading' });
  const [text, setText] = createSignal('');
  const [time, setTime] = createSignal(UNTIL_ENDED);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');

  function load() {
    setAgents({ state: 'loading' });
    loadAgents(stop.signal).then(
      (all) => {
        if (stop.signal.aborted) return;
        // Nexus lends to a VM, so an agent without one can't have the device.
        setAgents({ state: 'ready', value: all.filter((a) => a.vmId).map((a) => ({ kind: 'agent', ...a })) });
      },
      (e) => { if (!stop.signal.aborted) setAgents({ state: 'failed', message: reason(e) }); },
    );
  }
  createEffect(() => undefined, load);

  const all = () => { const a = agents(); return a.state === 'ready' ? a.value : []; };
  const failure = () => { const a = agents(); return a.state === 'failed' ? a.message : ''; };
  const found = createMemo(() => findTargets(all(), text()));
  const count = () => (agents().state === 'ready' ? countCaption(found().length, !!text().trim(), ['agent', 'agents']) : 'Loading agents…');

  /** After the window is open: the field isn't ready when that looks for where to start. */
  const focusSearch = (results: HTMLElement) =>
    void setTimeout(() => results.parentElement?.querySelector<HTMLElement>('void-input input')?.focus());

  async function choose(id: string) {
    const agent = all().find((a) => a.id === id);
    const { device_id: deviceId } = props.device;
    if (!agent || !deviceId || busy()) return;
    setBusy(true);
    setError('');
    try {
      await lendDevice(deviceId, agent.vmId, Number(time()) || undefined);
      // The row says who has it as soon as Nexus has told the app.
      if (!stop.signal.aborted) props.onClose();
    } catch (e) {
      if (stop.signal.aborted) return void addToast('error', `Could not choose this agent. ${reason(e)}`);
      setError(reason(e));
      setBusy(false);
    }
  }

  return (
    <Frame title="Choose an agent" onClose={() => props.onClose()} actions={<Button onPress={() => props.onClose()}>Cancel</Button>}>
      <p class="device-dialog__quiet device-bridge__browser">{`${nameOf(props.device)}. Only the agent you choose can use it.`}</p>
      <Show
        when={!failure()}
        fallback={<>
          <div role="alert" data-lend-failed><Banner color="error">Could not load the agents. {failure()}</Banner></div>
          <div><Button onPress={load}>Try again</Button></div>
        </>}
      >
        <Search label={all().length ? `Search ${all().length.toLocaleString()} agents` : 'Search agents'} onInput={setText} />
        <div class="device-access__results" data-lend-results ref={focusSearch}>
          <ActionList
            label="Agents" items={found().slice(0, SHOWN)} caption={(a) => a.about || a.id}
            action={() => 'Choose'} disabled={() => busy()} onAction={(a) => void choose(a.id)}
          />
          <p class="device-dialog__quiet" aria-live="polite" data-lend-count>{count()}</p>
        </div>
        <void-field label="How long">
          <Choice label="How long" value={time()} options={TIMES} onChange={setTime} />
        </void-field>
      </Show>
      <Show when={error()}><div role="alert" data-lend-error><Banner color="error">Could not choose this agent. {error()}</Banner></div></Show>
    </Frame>
  );
};

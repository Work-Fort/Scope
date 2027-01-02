// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, type Component } from 'solid-js';
import { fortIcon, removeFortIcon } from '../lib/fort-icon';
import { fortLabel } from '../lib/forts';
import { Button } from '../access/parts';
import FortIcon from './fort-icon';
import FortIconDialog from './fort-icon-dialog';
import SettingsGroup from './settings-group';

/** Settings > Forts: the open fort's icon, for whoever may change it. */
const FortIconSettings: Component<{ fort: string }> = (props) => {
  const [file, setFile] = createSignal<File | null>(null);
  const [error, setError] = createSignal('');
  const [removing, setRemoving] = createSignal(false);
  let input: HTMLInputElement | undefined;
  const own = () => fortIcon(props.fort).version !== '';
  const choose = () => {
    setError('');
    input?.click();
  };
  const chosen = () => {
    const next = input?.files?.[0];
    if (next) setFile(() => next);
    // So that the same file can be chosen again.
    if (input) input.value = '';
  };

  async function remove() {
    if (removing()) return;
    setRemoving(true);
    setError('');
    try {
      await removeFortIcon(props.fort);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <Show when={fortIcon(props.fort).canEdit}>
      <SettingsGroup label="Fort icon" heading name="fort-icon">
        <void-rows>
          <void-row class="fort-icon-row">
            <div class="fort-icon-row__what">
              <FortIcon fort={props.fort} size={48} />
              <void-row-text>
                <span>Icon of {fortLabel(props.fort)}</span>
                <span data-void-type="caption">{own() ? 'Everybody in this Fort sees it.' : 'This Fort uses the WorkFort icon.'}</span>
              </void-row-text>
            </div>
            <void-actions class="fort-icon-row__actions">
              <Show when={own()} fallback={<Button onPress={choose}>Add icon…</Button>}>
                <Button color="caution" disabled={removing()} onPress={() => void remove()}>Remove</Button>
                <Button disabled={removing()} onPress={choose}>Change…</Button>
              </Show>
            </void-actions>
          </void-row>
        </void-rows>
      </SettingsGroup>
      <Show when={error()}>
        <p class="fort-settings__error" role="alert">{error()}</p>
      </Show>
      <input
        ref={(el) => (input = el)}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        data-input="fort-icon"
        onChange={chosen}
      />
      <FortIconDialog fort={props.fort} file={file()} onChoose={choose} onClose={() => setFile(null)} />
    </Show>
  );
};

export default FortIconSettings;

// SPDX-License-Identifier: Apache-2.0
/** Who can use one shell, and the way to turn it on: always for somebody, whom the window names. */
import type { Component } from 'solid-js';
import { createAccess } from '../components/device-access';
import { newestFirst } from '../lib/device-grants';
import { addRecipients, allowedRecipients, closeShellWindow, removeRecipients, type AccessState } from './api';
import { Header } from './parts';

const AccessWindow: Component<{ state: AccessState }> = (props) => {
  const { shell, turn_on, fort_name } = props.state;
  const { Lists, Actions } = createAccess({
    device: { kind: 'shell', label: shell.label },
    load: () => allowedRecipients(),
    change: async (how, some, shown) => newestFirst(await (how === 'add' ? addRecipients : removeRecipients)(some), how === 'add' ? some : [], shown),
    turnOn: turn_on,
    onTurnedOn: () => void closeShellWindow(),
  });
  return (
    <main class="shells-window">
      <Header title={`Who can use ${shell.label}`} fort={fort_name} />
      <div class="shells-window__body who-dialog__body"><Lists /></div>
      <footer class="shells-window__footer who-dialog__actions"><Actions /></footer>
    </main>
  );
};

export default AccessWindow;

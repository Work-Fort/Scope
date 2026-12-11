import 'virtual:uno.css';
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import './global.css';
import { render } from 'solid-js/web';
import { installTauriShims } from './lib/mobile';
import App from './app';

installTauriShims();

if (import.meta.env.DEV) import('@voidable/ui/dev');

render(() => <App />, document.getElementById('app')!);

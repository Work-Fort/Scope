import 'virtual:uno.css';
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import './global.css';
import { render } from 'solid-js/web';
import App from './app';

if (import.meta.env.DEV) import('@voidable/ui/dev');

render(() => <App />, document.getElementById('app')!);

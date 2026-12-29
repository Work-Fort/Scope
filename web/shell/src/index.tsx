import 'virtual:uno.css';
import '@voidable/ui';
import '@voidable/theme';
// Every preset and skin, for Settings > Theme (each is under 7 kB).
import '@voidable/theme/themes/aurora.css';
import '@voidable/theme/themes/capsule.css';
import '@voidable/theme/themes/console.css';
import '@voidable/theme/themes/dune.css';
import '@voidable/theme/themes/iris.css';
import '@voidable/theme/themes/orbit.css';
import '@voidable/theme/themes/paper.css';
import '@voidable/theme/themes/void.css';
import '@voidable/theme/skins/loft.css';
import '@voidable/theme/skins/slab.css';
import './global.css';
import './access/access.css';
import './storage/storage.css';
import { loadAndroidHost } from './lib/android-host';
import { startHost } from './lib/host';
import { loadShellStorage } from './lib/shell-storage';

// First of all: the host's requests need its token. Modules read the settings
// as they load, so the shell itself is loaded after them.
startHost();
void Promise.all([loadShellStorage(), loadAndroidHost()]).then(() => import('./main'));

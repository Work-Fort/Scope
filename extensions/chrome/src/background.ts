// SPDX-License-Identifier: Apache-2.0

import { Copilot } from './copilot';

// Chrome wants every listener before the first turn of the worker is over.
const copilot = new Copilot();
chrome.runtime.onConnect.addListener((port) => copilot.popup(port));
chrome.tabs.onCreated.addListener((tab) => copilot.tabCreated(tab));
chrome.tabs.onUpdated.addListener((id, _change, tab) => copilot.tabUpdated(id, tab));
chrome.tabs.onRemoved.addListener((id) => copilot.tabRemoved(id));
chrome.tabs.onReplaced.addListener((added, removed) => copilot.tabReplaced(added, removed));
chrome.debugger.onEvent.addListener((source, method, params) => copilot.debuggerEvent(source, method, params));
chrome.debugger.onDetach.addListener((source, reason) => copilot.debuggerDetached(source, reason));
chrome.tabs.onActivated.addListener(() => void copilot.frontChanged());
chrome.windows.onFocusChanged.addListener(() => void copilot.frontChanged());

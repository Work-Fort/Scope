import type { Component } from 'solid-js';

/** The three lines of a "Menu" button, which has the label. */
const MenuIcon: Component = () => (
  <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
    <line x1="1" y1="4" x2="17" y2="4" />
    <line x1="1" y1="9" x2="17" y2="9" />
    <line x1="1" y1="14" x2="17" y2="14" />
  </svg>
);

export default MenuIcon;

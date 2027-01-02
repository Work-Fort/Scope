// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';

/** What is given, and the fort that gets it. */
export const Header: Component<{ title: string; fort: string }> = (props) => (
  <header class="shells-window__header">
    <h1>{props.title}</h1>
    <p class="shells-window__fort" data-fort>Fort: {props.fort}</p>
  </header>
);

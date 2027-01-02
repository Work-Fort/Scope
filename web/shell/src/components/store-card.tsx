// SPDX-License-Identifier: Apache-2.0
/** An app or a workflow in the App Store's lists. */
import { For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import AppIcon from './app-icon';

/** How many tags a card shows before the rest go behind its `⋯`. */
const CARD_TAGS = 2;

/** A card's first tags, and at the card's right edge a `⋯` with all of them when there are more. */
const CardTags: Component<{ label: string; tags: string[] }> = (props) => {
  const Tag: Component<{ tag: string }> = (p) => <void-badge variant="outline" data-app-tag>{p.tag}</void-badge>;
  return (
    <div class="app-store__tags" data-app-tags>
      <For each={props.tags.slice(0, CARD_TAGS)}>{(tag) => <Tag tag={tag} />}</For>
      <Show when={props.tags.length > CARD_TAGS}>
        <void-popover side="bottom" align="end" class="app-store__more">
          <void-popover-trigger>
            <void-button size="sm" variant="outline" class="app-store__more-tags" aria-label={`All tags for ${props.label}`} data-action="all-tags">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="5" cy="12" r="2" />
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
              </svg>
            </void-button>
          </void-popover-trigger>
          <void-popover-content class="app-store__tags-popover" data-all-tags>
            <div class="app-store__all-tags">
              <For each={props.tags}>{(tag) => <Tag tag={tag} />}</For>
            </div>
          </void-popover-content>
        </void-popover>
      </Show>
    </div>
  );
};

interface Props {
  /** The catalog name (slug) of the app or the workflow. */
  app?: string;
  workflow?: string;
  /** ID of the source that lists it. */
  source: string;
  label: string;
  icon?: string;
  tagline: string;
  version: string;
  author: string;
  tags: string[];
  href: string;
  onOpen: () => void;
  /** Its states, such as Installed. */
  children?: JSX.Element;
}

const StoreCard: Component<Props> = (props) => (
  <void-card variant="bordered" data-catalog-app={props.app} data-catalog-workflow={props.workflow} data-catalog-source={props.source}>
    <void-card-header>
      <void-card-title>
        <span class="app-store__card-head">
          <AppIcon name={props.app ?? props.workflow ?? ''} label={props.label} src={props.icon} size={52} />
          <span class="app-store__card-name">
            <a link href={props.href} onClick={() => props.onOpen()}>{props.label}</a>
          </span>
          <span class="app-store__card-tagline">{props.tagline}</span>
        </span>
      </void-card-title>
    </void-card-header>
    <void-card-body>
      <div class="app-store__card-body">
        <div class="app-store__meta">
          <span class="app-store__version" data-app-meta>v{props.version.replace(/^v/, '')} by {props.author}</span>
          {props.children}
        </div>
        <CardTags label={props.label} tags={props.tags} />
      </div>
    </void-card-body>
  </void-card>
);

export default StoreCard;

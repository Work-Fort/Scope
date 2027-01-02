import { For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { compatibilityIssueText, type CatalogApp, type CompatibilityIssue } from '../lib/app-catalog';
import { voidOn } from '../lib/void-events';
import AppIcon from './app-icon';

/** The way back, above a page. */
export const BackLink: Component<{ href: string; action: string; children: JSX.Element }> = (props) => (
  <a link href={props.href} class="app-page__back" data-action={props.action}>
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>
    {props.children}
  </a>
);

/** The way back to the catalog, above an app's page. */
export const AllAppsLink: Component<{ href: string }> = (props) => <BackLink href={props.href} action="all-apps">All apps</BackLink>;

interface Props {
  app: CatalogApp;
  /** All of the app's tags, in the order the cards have them. */
  tags: string[];
  /** Name of the store that lists the app. The line is left out without one. */
  source?: string;
  issues: CompatibilityIssue[];
  installed: boolean;
  /** False until it is known what the user may do in this fort. */
  ready: boolean;
  /** Opens the setup window. */
  onInstall: () => void;
}

/** A catalog app's page (`/forts/:fort/apps/:app`), under the link back to the catalog. */
const AppDetailPage: Component<Props> = (props) => (
  <>
    <header class="app-page__head">
      <span class="app-page__icon">
        <AppIcon name={props.app.name} label={props.app.label} src={props.app.icon_url} size={72} />
      </span>
      <div class="app-page__title">
        <h1 data-void-type="title">{props.app.label}</h1>
        <p>{props.app.tagline}</p>
      </div>
      <div class="app-page__actions">
        <Show when={props.installed}>
          <void-state color="success" data-app-installed>Installed</void-state>
        </Show>
        <void-button
          variant={props.installed ? 'outline' : 'filled'}
          prop:disabled={!props.ready || props.issues.length > 0}
          ref={voidOn('void-button', 'void-click', () => props.onInstall())}
          data-action="install"
        >
          {props.installed ? 'Reinstall' : 'Install'}
        </void-button>
      </div>
    </header>

    <void-split ratio="2:1">
      <void-stack gap="group">
        <For each={props.issues}>
          {(issue) => (
            <void-alert color="warning" data-compat-issue>
              <void-alert-title>Upgrade required</void-alert-title>
              <void-alert-description>{compatibilityIssueText(issue)}</void-alert-description>
            </void-alert>
          )}
        </For>
        <void-section data-app-about>
          <void-section-head><h2>About</h2></void-section-head>
          <p class="app-page__description">{props.app.description}</p>
        </void-section>
        <Show when={props.app.commands?.length}>
          <void-section data-app-commands>
            <void-section-head><h2>Slash commands</h2></void-section-head>
            <dl class="app-page__commands">
              <For each={props.app.commands}>
                {(cmd) => (
                  <div data-app-command={cmd.name} title={cmd.usage ?? `/${cmd.name}`}>
                    <dt>/{cmd.name}</dt>
                    <dd>{cmd.description}</dd>
                  </div>
                )}
              </For>
            </dl>
          </void-section>
        </Show>
      </void-stack>

      <void-card variant="bordered" class="app-page__info" data-app-info>
        <void-card-body>
          <void-rows>
            <Show when={props.source}>
              <void-row data-info="source"><void-row-text><span class="app-page__label">Source</span></void-row-text><span>{props.source}</span></void-row>
            </Show>
            <void-row data-info="version"><void-row-text><span class="app-page__label">Version</span></void-row-text><span>{props.app.version.replace(/^v/, '')}</span></void-row>
            <void-row data-info="author">
              <void-row-text><span class="app-page__label">Made by</span></void-row-text>
              <span>
                <Show when={props.app.author.url} fallback={props.app.author.name}>
                  <a href={props.app.author.url} target="_blank" rel="noopener noreferrer">{props.app.author.name}</a>
                </Show>
              </span>
            </void-row>
            <void-row data-info="license"><void-row-text><span class="app-page__label">License</span></void-row-text><span>{props.app.license}</span></void-row>
            <Show when={props.app.repo_url || props.app.docs_url}>
              <void-row data-info="links">
                <void-row-text><span class="app-page__label">Links</span></void-row-text>
                <span class="app-page__values">
                  <Show when={props.app.repo_url}>
                    <a href={props.app.repo_url} target="_blank" rel="noopener noreferrer">Code</a>
                  </Show>
                  <Show when={props.app.docs_url}>
                    <a href={props.app.docs_url} target="_blank" rel="noopener noreferrer">Documentation</a>
                  </Show>
                </span>
              </void-row>
            </Show>
            <void-row data-info="tags">
              <void-row-text><span class="app-page__label">Tags</span></void-row-text>
              <span class="app-page__values app-page__values--tags">
                <For each={props.tags}>{(tag) => <void-badge variant="outline" data-app-tag>{tag}</void-badge>}</For>
              </span>
            </void-row>
          </void-rows>
        </void-card-body>
      </void-card>
    </void-split>
  </>
);

export default AppDetailPage;

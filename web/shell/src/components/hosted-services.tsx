import { For, Show, createEffect, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { useParams } from '@solidjs/router';
import { paged, Pager } from '../access/parts';
import { canOpen, findHosted, groupByProject, hostedServices, loadProjectNames, openHosted, opensIn, projectName } from '../lib/hosted-services';
import { voidOn } from '../lib/void-events';
import ExternalLinkIcon from './external-link-icon';

const PAGE_SIZE = 20;

/** The App Store's list of all hosted services: search first, one page at a time, under their projects. */
const HostedServices: Component<{ query: string }> = (props) => {
  const params = useParams<{ fort: string }>();
  const [query, setQuery] = createSignal('');
  const nameOf = (id: string) => projectName(params.fort, id);
  const total = () => hostedServices().length;
  const found = createMemo(() => findHosted(hostedServices(), query().trim(), nameOf));
  const pages = paged(found, PAGE_SIZE);
  const groups = createMemo(() => groupByProject(pages.items(), nameOf));
  createEffect(() => props.query, (q) => { setQuery(q); pages.go(1); });
  onSettled(() => { void loadProjectNames(params.fort); });

  return (
    <div class="hosted-services">
      <div class="app-store__toolbar">
        <void-input
          class="app-store__search"
          type="search"
          placeholder="Search by service or project"
          aria-label="Search hosted services by service or project"
          prop:value={query()}
          ref={voidOn('void-input', 'void-input', (e) => { setQuery(e.detail.value); pages.go(1); })}
        />
        <span class="app-store__subtitle" aria-live="polite" data-hosted-count>
          {query().trim() ? `${found().length} of ${total()} services` : `${total()} services`}
        </span>
      </div>
      <Show
        when={found().length > 0}
        fallback={
          <void-empty size="sm" data-hosted-empty>
            <h3>{total() ? 'No service or project matches' : 'No hosted services'}</h3>
            <p>{total() ? 'Check the spelling, or search for part of the name.' : 'Services that your projects publish appear here.'}</p>
          </void-empty>
        }
      >
        <For each={groups()} keyed={(g) => g.id}>
          {(group) => (
            <section class="hosted-services__group" data-project={group().id} aria-label={group().name}>
              <h3 class="hosted-services__project">{group().name}</h3>
              <void-rows>
                <For each={group().services} keyed={(s) => s.name}>
                  {(svc) => (
                    <void-row data-hosted={svc().name}>
                      <void-row-text>
                        <span class="hosted-services__name">
                          <void-status-dot status={svc().connected ? 'online' : 'offline'} />
                          <span>{svc().label}</span>
                        </span>
                        <span data-void-type="caption">{svc().connected ? 'Running' : 'Not responding'}{canOpen(svc()) ? '' : ' · Not available in WorkFort yet'}</span>
                      </void-row-text>
                      <Show when={canOpen(svc())}>
                        <void-actions>
                          <void-button
                            size="sm"
                            variant="outline"
                            aria-label={`Open ${svc().label} in ${opensIn()}`}
                            ref={voidOn('void-button', 'void-click', () => void openHosted(params.fort, svc()))}
                          >
                            Open <ExternalLinkIcon />
                          </void-button>
                        </void-actions>
                      </Show>
                    </void-row>
                  )}
                </For>
              </void-rows>
            </section>
          )}
        </For>
        <Pager of={pages} label="Pages of hosted services" />
      </Show>
    </div>
  );
};

export default HostedServices;

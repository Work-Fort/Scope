// SPDX-License-Identifier: Apache-2.0
/** Where the editor shows up in the shell: Settings > Access, and a page for each service and for bundles. */
import { createMemo, For, Show, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { useLocation, useNavigate, useParams } from '@solidjs/router';
import { services } from '../stores/services';
import { requestOpenSettings } from '../stores/settings-request';
import { policyBase, servesPolicy } from './api';
import { Bundles, type PolicyService } from './bundles';
import { PermissionEditor } from './editor';
import { Button } from './parts';

const hasHive = () => services().some((s) => s.enabled && s.name === 'hive');

/** Settings > Access: every service that serves the shared policy contract. It doesn't grow with people. */
export const AccessSettings: Component<{ onLeave: () => void }> = (props) => {
  const params = useParams<{ fort: string }>();
  const navigate = useNavigate();
  const list = createMemo(() => services().filter(servesPolicy));
  const open = (path: string) => {
    props.onLeave();
    navigate(`/forts/${params.fort}/access/${path}`);
  };
  return (
    <div class="access settings-access"><div class="stack">
      <p class="quiet">See who can do what in each service.</p>
      <section>
        <h3>Services</h3>
        <Show when={list().length} fallback={<p class="quiet">No service in this fort shares its permissions with Scope yet.</p>}>
          <void-rows>
            <For each={list()} keyed={(s) => s.name}>
              {(s) => {
                const problem = () => (!policyBase(params.fort, s()) ? 'Doesn’t say where its permissions are, so they can’t be opened.'
                  : s().connected ? '' : 'Not reachable right now.');
                return (
                  <void-row data-access-service={s().name}>
                    <void-row-text>
                      <span>{s().label}</span>
                      <Show when={problem()}><span data-void-type="caption">{problem()}</span></Show>
                    </void-row-text>
                    <Button size="sm" label={`Open access to ${s().label}`} disabled={!!problem()} onPress={() => open(`service/${encodeURIComponent(s().name)}`)}>
                      Open
                    </Button>
                  </void-row>
                );
              }}
            </For>
          </void-rows>
        </Show>
      </section>
      <Show when={hasHive()}>
        <section>
          <h3>In every service</h3>
          <void-rows>
            <void-row>
              <void-row-text>
                <span>Bundles</span>
                <span data-void-type="caption">Sets of access that work in every service. Kept in Hive.</span>
              </void-row-text>
              <Button size="sm" label="Open bundles" onPress={() => open('bundles')}>Open</Button>
            </void-row>
          </void-rows>
        </section>
      </Show>
    </div></div>
  );
};

const Page: Component<{ trail: string; title: string; about?: string; children: JSX.Element }> = (props) => (
  <div class="access access-page">
    <void-page>
      <void-page-head flush>
        <void-breadcrumbs>
          <void-breadcrumbs-list>
            <void-breadcrumbs-item>
              <a href="#access" onClick={(e) => { e.preventDefault(); requestOpenSettings('access'); }}>Access</a>
            </void-breadcrumbs-item>
            <void-breadcrumbs-item aria-current="page">{props.trail}</void-breadcrumbs-item>
          </void-breadcrumbs-list>
        </void-breadcrumbs>
        <h1>{props.title}</h1>
        <Show when={props.about}><p>{props.about}</p></Show>
      </void-page-head>
      {props.children}
    </void-page>
  </div>
);
const Waiting = () => <p class="quiet">{services().length ? 'This service doesn’t share its permissions with Scope.' : 'Loading…'}</p>;

/** `/forts/:fort/access/service/:service` */
export const ServiceAccessPage: Component = () => {
  const params = useParams<{ fort: string; service: string }>();
  const navigate = useNavigate();
  // Strings, so the regular service poll doesn't load the editor again.
  const name = createMemo(() => decodeURIComponent(params.service));
  const service = createMemo(() => services().find((s) => s.name === name() && servesPolicy(s)));
  const label = createMemo(() => service()?.label ?? name());
  const base = createMemo(() => policyBase(params.fort, service()));
  return (
    <Page trail={label()} title={`Access to ${label()}`}>
      <Show when={base()} keyed fallback={<Waiting />}>
        {(url) => (
          <PermissionEditor
            fort={params.fort} base={url} label={label()}
            onOpenBundle={hasHive() ? (bundle) => navigate(`/forts/${params.fort}/access/bundles?name=${encodeURIComponent(bundle)}`) : undefined}
          />
        )}
      </Show>
    </Page>
  );
};

/** `/forts/:fort/access/bundles` */
export const BundlesPage: Component = () => {
  const params = useParams<{ fort: string }>();
  const location = useLocation();
  const list = createMemo(() => services().filter(servesPolicy).flatMap((s): PolicyService[] => {
    const base = policyBase(params.fort, s);
    return base ? [{ name: s.name, label: s.label, base }] : [];
  }));
  return (
    <Page trail="Bundles" title="Bundles" about="Access that works the same in every service. Kept in Hive.">
      <Show when={services().length} fallback={<p class="quiet">Loading…</p>}>
        <Bundles fort={params.fort} services={list()} initial={new URLSearchParams(location.search).get('name') ?? undefined} />
      </Show>
    </Page>
  );
};

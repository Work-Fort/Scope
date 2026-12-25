import type { Component } from 'solid-js';
import type { ServiceInfo } from '../lib/api';
import { openHosted, opensIn } from '../lib/hosted-services';
import { voidOn } from '../lib/void-events';
import ExternalLinkIcon from './external-link-icon';

/**
 * What the address of a project's service shows in WorkFort. Following a link
 * here opens nothing: the user has to press the button.
 */
const HostedNotice: Component<{ fort: string; service: ServiceInfo }> = (props) => (
  <div class="shell-unavailable" data-hosted-notice>
    <void-empty>
      <h3>{props.service.label} opens in {opensIn()}</h3>
      <p>A project hosts this service, so it runs outside WorkFort.</p>
      <void-button
        variant="outline"
        ref={voidOn('void-button', 'void-click', () => void openHosted(props.fort, props.service))}
      >
        Open {props.service.label} <ExternalLinkIcon />
      </void-button>
    </void-empty>
  </div>
);

export default HostedNotice;

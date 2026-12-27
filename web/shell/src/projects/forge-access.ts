// SPDX-License-Identifier: Apache-2.0
/**
 * The person's own access to a forge while the wizard is open. The token stays
 * in this object: it is never in a signal, in storage or in a request to any
 * service but Combine, and it is gone once the setup started or the wizard closed.
 */
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { ForgeGrantState, RepoVisibility, type CreateImportSourceResponse, type ForgeGrant } from '@workfort/proto';
import { createGrant, createImportSource, dropImportSource, newKey, ProvisioningFailure, revokeGrant } from './api';
import { grantFor, type Access, type Draft } from './model';

/** Time that must be left for a plan to be made and started. */
const MARGIN_MS = 5 * 60_000;

interface Held<T> { key: string; value: T }

export class ForgeAccess {
  private token = '';
  private version = 0;
  private source?: Held<CreateImportSourceResponse>;
  private grant?: Held<ForgeGrant>;
  /** The key of a grant that was asked for, so that a lost answer doesn't make a second one. */
  private asked?: { key: string; idempotencyKey: string };

  constructor(private readonly fort: string) {}

  get hasToken() { return this.token !== ''; }

  setToken(token: string): void {
    if (token.trim() === this.token) return;
    this.token = token.trim();
    // What was made with another token is for another account.
    this.version += 1;
  }

  /** Makes what the choices need, keeps what still fits, and withdraws the rest. */
  async ensure(d: Draft): Promise<Access> {
    const grant = await this.ensureGrant(d);
    const url = d.mode === 'import' && d.sourcePrivate ? d.sourceUrl
      // The content comes from the original. The fork is only where branches are pushed.
      : d.mode === 'fork' && grant?.target?.upstreamVisibility !== RepoVisibility.PUBLIC ? d.upstreamUrl
      : '';
    return { grant, source: await this.ensureSource(url.trim(), d.teamId) };
  }

  /** The setup has them now. */
  started(): void {
    this.source = undefined;
    this.grant = undefined;
    this.forgetToken();
  }

  /** The wizard closed without a setup. */
  abandon(): void {
    this.forgetToken();
    this.dropSource();
    this.dropGrant();
  }

  private forgetToken(): void {
    this.token = '';
    this.version += 1;
  }

  private async ensureGrant(d: Draft): Promise<ForgeGrant | undefined> {
    const wanted = grantFor(d);
    const key = wanted ? JSON.stringify([this.version, wanted]) : '';
    const held = this.grant;
    if (held && held.key === key && held.value.state === ForgeGrantState.PENDING && lasts(held.value.pendingUntil)) return held.value;
    this.dropGrant();
    if (!wanted) return undefined;
    if (this.asked?.key !== key) this.asked = { key, idempotencyKey: newKey() };
    const value = await createGrant(this.fort, { ...wanted, token: this.token, idempotencyKey: this.asked.idempotencyKey });
    this.asked = undefined;
    if (value.target && d.mode === 'fork' && !value.target.forkVerified) {
      this.grant = { key: '', value };
      this.dropGrant();
      throw new ProvisioningFailure(422, 'Combine couldn’t verify that the second repository is a fork of the first.');
    }
    this.grant = { key, value };
    return value;
  }

  private async ensureSource(sourceUrl: string, teamId: string): Promise<CreateImportSourceResponse | undefined> {
    const key = sourceUrl ? JSON.stringify([this.version, sourceUrl, teamId]) : '';
    if (this.source && this.source.key === key && lasts(this.source.value.expiresAt)) return this.source.value;
    this.dropSource();
    if (!sourceUrl) return undefined;
    const value = await createImportSource(this.fort, { sourceUrl, teamId, token: this.token });
    this.source = { key, value };
    return value;
  }

  // Both end by themselves within an hour, so a failure here needs no answer.
  private dropSource(): void {
    if (this.source) void dropImportSource(this.fort, this.source.value.importRef).catch(() => {});
    this.source = undefined;
  }
  private dropGrant(): void {
    if (this.grant) void revokeGrant(this.fort, this.grant.value.grantId).catch(() => {});
    this.grant = undefined;
  }
}

const lasts = (until: Parameters<typeof timestampMs>[0] | undefined) => !until || timestampMs(until) - Date.now() > MARGIN_MS;

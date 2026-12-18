import { describe, expect, it } from 'vitest';
import { parseCatalog } from './app-catalog';
import { exampleApp } from './app-catalog.fixture';
import {
  applyOidcContext,
  generateDeploy,
  initialDeployInputs,
  interpolatePlaceholders,
  random32,
  validateDeployInputs,
} from './app-deploy';

const app = () =>
  parseCatalog({ schema_version: 1, updated_at: '2026-12-18T00:00:00Z', apps: [exampleApp()] }).catalog.apps[0];

const ctx = { issuer: 'https://id.example.com', audience: 'workfort', jwksUrl: 'http://id:8080/jwks' };

describe('random32', () => {
  it('is 32 random bytes as 64 lowercase hex characters', () => {
    const a = random32();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(random32()).not.toBe(a);
  });
});

describe('placeholders', () => {
  it('substitutes the standard fort values and leaves unknown ones', () => {
    expect(interpolatePlaceholders('${WORKFORT_OIDC_ISSUER}', ctx)).toBe('https://id.example.com');
    expect(interpolatePlaceholders('${WORKFORT_OIDC_JWKS_URL}', ctx)).toBe('http://id:8080/jwks');
    expect(interpolatePlaceholders('${WORKFORT_OIDC_AUDIENCE}', {})).toBe('${WORKFORT_OIDC_AUDIENCE}');
    expect(interpolatePlaceholders('${OTHER}', ctx)).toBe('${OTHER}');
  });
});

describe('deploy inputs', () => {
  it('generates secrets and interpolates defaults', () => {
    const inputs = initialDeployInputs(app(), ctx);
    expect(inputs.env.MEDIA_SIGNING_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(inputs.env.OIDC_ISSUER).toBe('https://id.example.com');
    expect(inputs.binds).toEqual({ library: '' });
  });

  it('asks for required bind paths and unresolved placeholders', () => {
    const inputs = initialDeployInputs(app(), {});
    const errors = validateDeployInputs(app(), inputs);
    expect(errors['bind:library']).toBe('Choose a host path');
    expect(errors['env:OIDC_ISSUER']).toMatch(/placeholder/);
    expect(errors['env:MEDIA_SIGNING_KEY']).toBeUndefined();

    const filled = applyOidcContext(app(), { ...inputs, binds: { library: '/srv/library' } }, ctx);
    expect(validateDeployInputs(app(), filled)).toEqual({});
    expect(validateDeployInputs(app(), { ...filled, binds: { library: 'relative' } })['bind:library']).toMatch(/absolute/);
  });
});

describe('generateDeploy', () => {
  it('writes a compose file with data and bind mounts and keeps secrets in .env', () => {
    const inputs = initialDeployInputs(app(), ctx);
    inputs.binds.library = '/srv/my library';
    const { compose, env } = generateDeploy(app(), inputs);
    expect(compose).toContain('services:\n  example-app:\n');
    expect(compose).toContain('    image: "ghcr.io/example-org/example-app:0.1.0"');
    expect(compose).toContain('    env_file: .env');
    expect(compose).toContain('      - "8080:8080"');
    expect(compose).toContain('      - "example-app-data:/data"');
    expect(compose).toContain('      - "/srv/my library:/library:ro"');
    expect(compose).toContain('volumes:\n  example-app-data: {}');
    expect(compose).not.toContain(inputs.env.MEDIA_SIGNING_KEY);

    expect(env).toContain('OIDC_ISSUER=https://id.example.com');
    expect(env).toContain('OIDC_AUDIENCE=workfort');
    expect(env).toMatch(/^MEDIA_SIGNING_KEY=[0-9a-f]{64}$/m);
    expect(env).toContain('# HMAC key for short-lived signed media URLs (required)');
  });

  it('quotes .env values that need it and leaves out unset optional binds', () => {
    const a = app();
    a.container.volumes[1].required = false;
    const inputs = initialDeployInputs(a, ctx);
    inputs.env.OIDC_AUDIENCE = 'has space "and" $dollar';
    const { compose, env } = generateDeploy(a, inputs);
    expect(env).toContain('OIDC_AUDIENCE="has space \\"and\\" \\$dollar"');
    expect(compose).not.toContain(':/library');
  });
});

import { describe, expect, it } from 'vitest';
import { parseCatalog } from './app-catalog';
import { exampleApp } from './app-catalog.fixture';
import {
  applyOidcContext,
  envLine,
  generateDeploy,
  initialDeployInputs,
  interpolatePlaceholders,
  isOwnAddress,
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

describe('isOwnAddress', () => {
  it.each(['http://127.0.0.1:16180', 'http://LOCALHOST:8080/x', 'http://id.localhost', 'http://[::1]:18000', 'http://pylon:18000/.well-known/jwks.json'])(
    'knows %s as only reachable here', (url) => expect(isOwnAddress(url)).toBe(true));
  it.each(['https://id.example.com', 'http://192.168.1.5:18000', 'https://pylon.example.com', 'https://localhost.example.com', 'http://127.0.0.1.example.com', 'pylon', ''])(
    'takes %j as any other', (url) => expect(isOwnAddress(url)).toBe(false));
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
    expect(errors['bind:library']).toBe('Choose a folder');
    expect(validateDeployInputs(app(), inputs, { typedFolders: true })['bind:library']).toBe('Enter a folder');
    expect(errors['env:OIDC_ISSUER']).toMatch(/placeholder/);
    expect(errors['env:MEDIA_SIGNING_KEY']).toBeUndefined();

    const filled = applyOidcContext(app(), { ...inputs, binds: { library: '/srv/library' } }, ctx);
    expect(validateDeployInputs(app(), filled)).toEqual({});
    expect(validateDeployInputs(app(), { ...filled, binds: { library: 'relative' } })['bind:library']).toMatch(/full path/);
  });
});

describe('generateDeploy', () => {
  it('writes a compose file with data and bind mounts and keeps secrets in .env', () => {
    const inputs = initialDeployInputs(app(), ctx);
    inputs.binds.library = '/srv/my library';
    const { compose, env } = generateDeploy(app(), inputs);
    expect(compose).toMatch(/^# .+ \(example-app\) from WorkFort Apps\.\n/);
    expect(compose).toContain('# Apps > Add custom app, URL http://<this-host>:8080\n');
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

  it('keeps untrusted catalog descriptions on their comment line', () => {
    const a = app();
    a.label = 'Example\nservices:\n  evil:';
    a.container.env[0].description = 'Issuer\nEVIL=1\r\nOTHER=2';
    const { compose, env } = generateDeploy(a, initialDeployInputs(a, ctx));
    expect(env).toContain('# Issuer EVIL=1 OTHER=2 (required)\n');
    expect(env).not.toMatch(/^(EVIL|OTHER)=/m);
    expect(compose).not.toMatch(/^ {2}evil:/m);
    expect(compose.match(/^services:$/gm)).toHaveLength(1);
  });

  it('escapes line breaks in .env values so they cannot add keys', () => {
    const a = app();
    const inputs = initialDeployInputs(a, ctx);
    inputs.env.OIDC_AUDIENCE = 'aud\nEVIL=1\r\nOTHER=2';
    const { env } = generateDeploy(a, inputs);
    expect(env).toContain('OIDC_AUDIENCE="aud\\nEVIL=1\\r\\nOTHER=2"\n');
    expect(env).not.toMatch(/^(EVIL|OTHER)=/m);
    expect(envLine({ name: 'K' } as never, 'a\nb')).toBe('K="a\\nb"');
  });
});

// Test fixture (not shipped): the documented catalog.json v1 example.

/** The example entry from https://docs.workfort.dev/app-store. */
export const exampleApp = () => ({
  id: 'example-app',
  name: 'example-app',
  label: 'Example App',
  version: '0.1.0',
  tagline: 'Sample third-party WorkFort MFE app',
  description: 'Demonstrates pinned OCI images, data + bind mounts, OIDC placeholders, and generated secrets.',
  category: 'productivity',
  author: { name: 'Example Org', url: 'https://example.org' },
  license: 'Apache-2.0',
  min_voidable_ui: '0.37.0',
  min_scope_version: '0.37.0',
  container: {
    image: 'ghcr.io/example-org/example-app:0.1.0',
    platforms: ['linux/amd64', 'linux/arm64'],
    port: 8080,
    health_path: '/ui/health',
    volumes: [
      { name: 'data', mount_path: '/data', kind: 'data', read_only: false, description: 'Persistent application state' },
      { name: 'library', mount_path: '/library', kind: 'bind', read_only: true, required: true, description: 'Host directory containing read-only source files' },
    ],
    env: [
      { name: 'OIDC_ISSUER', required: true, default: '${WORKFORT_OIDC_ISSUER}', description: 'Fort OIDC issuer URL' },
      { name: 'OIDC_AUDIENCE', required: true, default: '${WORKFORT_OIDC_AUDIENCE}', description: 'Expected JWT audience' },
      { name: 'OIDC_JWKS_URL', required: true, default: '${WORKFORT_OIDC_JWKS_URL}', description: 'OIDC JWKS endpoint URL' },
      { name: 'MEDIA_SIGNING_KEY', required: true, secret: true, generate: 'random32', description: 'HMAC key for short-lived signed media URLs' },
    ],
  },
});

/** A whole catalog around `apps`. */
export const catalogOf = (apps: unknown[]) => ({ schema_version: 1, updated_at: '2026-12-18T00:00:00Z', apps });

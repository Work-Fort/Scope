import { createSignal, Show, type Component } from 'solid-js';

interface SignInFormProps {
  fort: string;
  onComplete: () => void;
}

const SignInForm: Component<SignInFormProps> = (props) => {
  const [email, setEmail] = createSignal('');
  const [password, setPassword] = createSignal('');
  const [error, setError] = createSignal('');
  const [loading, setLoading] = createSignal(false);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    setError('');

    if (!email() || !password()) {
      setError('Email and password are required');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`/forts/${props.fort}/api/auth/v1/sign-in/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email(),
          password: password(),
        }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.message ?? body.error ?? `Sign-in failed (${res.status})`);
        return;
      }

      props.onComplete();
    } catch (err: any) {
      setError(err.message ?? 'Network error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div style="max-width: 24rem; margin: 4rem auto; padding: var(--void-space-lg);">
      <h1 style="font-size: var(--void-text-lg); font-weight: var(--void-weight-semibold); margin-bottom: var(--void-space-md); color: var(--void-color-text);">
        Sign In
      </h1>

      <Show when={error()}>
        <void-banner color="error" style="margin-bottom: var(--void-space-md);">
          <void-banner-description>{error()}</void-banner-description>
        </void-banner>
      </Show>

      <form onSubmit={handleSubmit} style="display: flex; flex-direction: column; gap: var(--void-space-md);">
        <void-field label="Email" required>
          <void-input
            type="email"
            name="email"
            autocomplete="email"
            required
            value={email()}
            on:void-input={(e) => setEmail(e.detail.value)}
          />
        </void-field>
        <void-field label="Password" required>
          <void-input
            type="password"
            name="password"
            autocomplete="current-password"
            required
            value={password()}
            on:void-input={(e) => setPassword(e.detail.value)}
          />
        </void-field>
        <void-button variant="filled" type="submit" disabled={loading()} style="margin-top: var(--void-space-sm);">
          {loading() ? 'Signing in...' : 'Sign In'}
        </void-button>
      </form>
    </div>
  );
};

export default SignInForm;

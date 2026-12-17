import { createSignal, Show, type Component } from 'solid-js';
import { voidOn } from '../lib/void-events';

interface SetupFormProps {
  fort: string;
  onComplete: () => void;
}

const SetupForm: Component<SetupFormProps> = (props) => {
  const [email, setEmail] = createSignal('');
  const [username, setUsername] = createSignal('');
  const [password, setPassword] = createSignal('');
  const [confirm, setConfirm] = createSignal('');
  const [error, setError] = createSignal('');
  const [loading, setLoading] = createSignal(false);

  async function handleSubmit(e: Event) {
    e.preventDefault();
    setError('');

    if (password() !== confirm()) {
      setError('Passwords do not match');
      return;
    }
    if (!email() || !username() || !password()) {
      setError('All fields are required');
      return;
    }

    setLoading(true);
    try {
      const signUpRes = await fetch(`/forts/${props.fort}/api/auth/v1/sign-up/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email(),
          password: password(),
          name: username(),
          username: username(),
          displayName: username(),
        }),
      });

      if (!signUpRes.ok) {
        const body = await signUpRes.json().catch(() => ({}));
        setError(body.message ?? body.error ?? `Sign-up failed (${signUpRes.status})`);
        return;
      }

      const signInRes = await fetch(`/forts/${props.fort}/api/auth/v1/sign-in/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email(),
          password: password(),
        }),
      });

      if (!signInRes.ok) {
        setError('Account created but sign-in failed. Please refresh and sign in.');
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
        Create Admin Account
      </h1>
      <p style="font-size: var(--void-text-sm); color: var(--void-color-text-secondary); margin-bottom: var(--void-space-lg);">
        Set up the first account to get started with WorkFort.
      </p>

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
            prop:value={email()}
            ref={voidOn('void-input', 'void-input', (e) => setEmail(e.detail.value))}
          />
        </void-field>
        <void-field label="Username" required>
          <void-input
            type="text"
            name="username"
            autocomplete="username"
            required
            prop:value={username()}
            ref={voidOn('void-input', 'void-input', (e) => setUsername(e.detail.value))}
          />
        </void-field>
        <void-field label="Password" required>
          <void-input
            type="password"
            name="password"
            autocomplete="new-password"
            required
            prop:value={password()}
            ref={voidOn('void-input', 'void-input', (e) => setPassword(e.detail.value))}
          />
        </void-field>
        <void-field label="Confirm Password" required>
          <void-input
            type="password"
            name="confirmPassword"
            autocomplete="new-password"
            required
            prop:value={confirm()}
            ref={voidOn('void-input', 'void-input', (e) => setConfirm(e.detail.value))}
          />
        </void-field>
        <void-button variant="filled" type="submit" prop:disabled={loading()} style="margin-top: var(--void-space-sm);">
          {loading() ? 'Creating...' : 'Create Account'}
        </void-button>
      </form>
    </div>
  );
};

export default SetupForm;

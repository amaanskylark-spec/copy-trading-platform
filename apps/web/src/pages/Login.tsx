import { useState, type FormEvent } from 'react';
import { useAuth } from '../lib/auth';
import type { ApiError } from '../lib/api';
import { Button, ErrorBanner, Field, Input } from '../components/ui';

export function LoginPage() {
  const { login, register } = useAuth();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<ApiError | null>(null);
  const [pending, setPending] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      if (mode === 'login') await login(email, password);
      else await register(email, password, name);
    } catch (err) {
      setError(err as ApiError);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex min-h-full items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-8 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500">
            <svg viewBox="0 0 32 32" className="h-6 w-6"><path d="M7 21l6-7 4 4 7-8" stroke="#07090d" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </div>
          <div>
            <div className="text-lg font-semibold text-white">Copy Desk</div>
            <div className="text-xs text-slate-400">Copy your own master account to your own child accounts</div>
          </div>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-2xl border border-ink-700 bg-ink-900 p-6 shadow-panel">
          <h1 className="text-base font-semibold text-white">{mode === 'login' ? 'Sign in' : 'Create your account'}</h1>
          {mode === 'register' && (
            <Field label="Display name (optional)">
              <Input value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            </Field>
          )}
          <Field label="Email">
            <Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </Field>
          <Field label="Password" hint={mode === 'register' ? 'At least 10 characters with a letter and a number.' : undefined}>
            <Input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
          </Field>
          <ErrorBanner error={error} />
          <Button type="submit" variant="primary" className="w-full" loading={pending}>
            {mode === 'login' ? 'Sign in' : 'Create account'}
          </Button>
          <p className="text-center text-xs text-slate-400">
            {mode === 'login' ? 'No account yet? ' : 'Already registered? '}
            <button type="button" className="text-emerald-400 hover:underline" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(null); }}>
              {mode === 'login' ? 'Create one' : 'Sign in'}
            </button>
          </p>
        </form>
        <p className="mt-6 text-center text-[11px] leading-relaxed text-slate-500">
          For personal use with accounts you own or are authorised to operate. Not investment advice. Live trading is off by default and requires explicit confirmation.
        </p>
      </div>
    </div>
  );
}

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import axios from 'axios';
import { api, refreshAccessToken, setAccessToken, setUnauthenticatedHandler, toApiError } from './api';

export interface User {
  id: string;
  email: string;
  displayName: string | null;
  role: 'USER' | 'ADMIN';
}

interface AuthState {
  user: User | null;
  ready: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, displayName?: string) => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setUnauthenticatedHandler(() => setUser(null));
    (async () => {
      // Silent session restore from the httpOnly refresh cookie.
      const t = await refreshAccessToken();
      if (t) {
        try {
          setUser(await api.get<User>('/auth/me'));
        } catch {
          setUser(null);
        }
      }
      setReady(true);
    })();
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    try {
      const r = await axios.post('/api/v1/auth/login', { email, password }, { withCredentials: true });
      setAccessToken(r.data.data.accessToken);
      setUser(r.data.data.user);
    } catch (e) {
      throw toApiError(e);
    }
  }, []);

  const register = useCallback(async (email: string, password: string, displayName?: string) => {
    try {
      const r = await axios.post('/api/v1/auth/register', { email, password, displayName: displayName || undefined }, { withCredentials: true });
      setAccessToken(r.data.data.accessToken);
      setUser(r.data.data.user);
    } catch (e) {
      throw toApiError(e);
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await axios.post('/api/v1/auth/logout', {}, { withCredentials: true });
    } finally {
      setAccessToken(null);
      setUser(null);
    }
  }, []);

  const value = useMemo(() => ({ user, ready, login, register, logout }), [user, ready, login, register, logout]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}

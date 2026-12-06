import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react';
import { AuthUser, UserRole } from '@/types';
import { loginApi, registerApi, getMeApi, logoutApi, api, TOKEN_KEY } from '@/lib/api';
import { useInactivityLogout } from '@/hooks/use-inactivity-logout';

interface AuthContextType {
  user: AuthUser | null;
  login: (email: string, password: string, instituteCode?: string) => Promise<boolean>;
  register: (data: { name: string; email: string; password: string; role: string; institute_name?: string; institute_code?: string }) => Promise<boolean>;
  logout: () => Promise<void>;
  isAuthenticated: boolean;
  isLoading: boolean;
  institute: AuthUser['institute'] | null;
  hasModule: (module: string) => boolean;
  isRole: (...roles: UserRole[]) => boolean;
  /** Call after the user sets their own password (clears the first-login prompt) */
  markPasswordChanged: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

function normalizeAuthUser(raw: AuthUser): AuthUser {
  if (!raw) return raw;
  if (raw.institute) return raw;

  const source = raw as AuthUser & {
    institute_name?: string;
    institute_code?: string;
    modules_enabled?: Record<string, boolean>;
    ai_insight_enabled?: boolean;
    subscription_plan?: string;
    max_students?: number;
  };

  if (!raw.institute_id) return raw;

  return {
    ...raw,
    institute: {
      id: raw.institute_id,
      name: source.institute_name || '',
      code: source.institute_code || '',
      modules_enabled: source.modules_enabled || {},
      ai_insight_enabled: source.ai_insight_enabled ?? true,
      subscription_plan: source.subscription_plan,
      max_students: source.max_students,
    },
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Restore session on mount
  useEffect(() => {
    const restoreSession = async () => {
      try {
        const token = localStorage.getItem(TOKEN_KEY);
        if (!token) {
          setIsLoading(false);
          return;
        }

        // The free server can take ~1 minute to wake up: retry network/5xx errors
        // instead of throwing the saved login away.
        const delays = [2000, 4000, 8000, 15000, 30000];
        for (let attempt = 0; ; attempt++) {
          try {
            const response = await getMeApi();
            if (response.success && response.data?.user) {
              setUser(normalizeAuthUser(response.data.user as AuthUser));
            } else {
              api.clearToken();
            }
            break;
          } catch (error) {
            const status = (error as { status?: number })?.status ?? 0;
            const temporary = status === 0 || status >= 500;
            if (temporary && attempt < delays.length) {
              await new Promise(r => setTimeout(r, delays[attempt]));
              continue;
            }
            console.error('[AUTH] Failed to restore session:', error);
            if (!temporary) api.clearToken();
            break;
          }
        }
      } catch (error) {
        console.error('[AUTH] Failed to restore session:', error);
      } finally {
        setIsLoading(false);
      }
    };

    restoreSession();
  }, []);

  const login = async (email: string, password: string, instituteCode?: string): Promise<boolean> => {
    try {
      const response = await loginApi(email, password, instituteCode);

      if (response.success && response.data?.user) {
        setUser(normalizeAuthUser(response.data.user as AuthUser));
        return true;
      }

      return false;
    } catch (error) {
      console.error('[AUTH] Login error:', error);
      // Wrong email/password → false. Server asleep, offline or rate-limited → let the form show why.
      const status = (error as { status?: number })?.status ?? 0;
      if (status === 0 || status === 429 || status >= 500) throw error;
      return false;
    }
  };

  const register = async (data: { name: string; email: string; password: string; role: string; institute_name?: string; institute_code?: string }): Promise<boolean> => {
    try {
      const response = await registerApi(data);

      if (response.success && response.data?.user) {
        setUser(normalizeAuthUser(response.data.user as AuthUser));
        return true;
      }

      return false;
    } catch (error) {
      console.error('[AUTH] Registration error:', error);
      return false;
    }
  };

  const logout = useCallback(async () => {
    try {
      await logoutApi();
    } catch (error) {
      console.error('[AUTH] Logout error:', error);
    } finally {
      setUser(null);
    }
  }, []);

  // The API client gave up on the session (refresh failed): go back to the login page
  useEffect(() => {
    const onExpired = () => setUser(null);
    window.addEventListener('auth:session-expired', onExpired);
    return () => window.removeEventListener('auth:session-expired', onExpired);
  }, []);

  // Auto-logout after 30 minutes of inactivity
  useInactivityLogout(logout, !!user);

  const institute = user?.institute || null;

  const hasModule = (module: string): boolean => {
    if (!institute?.modules_enabled) return true; // default allow if no config
    return institute.modules_enabled[module] !== false;
  };

  const isRole = (...roles: UserRole[]): boolean => {
    if (!user) return false;
    return roles.includes(user.role);
  };

  if (isLoading) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={{
      user, login, register, logout,
      isAuthenticated: !!user, isLoading,
      institute, hasModule, isRole,
      markPasswordChanged: () => setUser(u => (u ? { ...u, must_change_password: false } : u)),
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

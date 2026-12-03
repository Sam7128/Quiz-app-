import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase } from '../services/supabase';
import { clearUserDataOnSignOut } from '../services/storage';
import { resetCloudPracticeAvailability } from '../services/cloudStorage';

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  session: null,
  loading: true,
  signOut: async () => {},
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const authSeqRef = useRef(0);
  const lastUserIdRef = useRef<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    const initialSeq = authSeqRef.current;

    // Check active sessions and sets the user
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!isMounted || authSeqRef.current !== initialSeq) return;
      const nextUserId = session?.user?.id ?? null;
      if (lastUserIdRef.current && nextUserId && lastUserIdRef.current !== nextUserId) {
        clearUserDataOnSignOut();
        resetCloudPracticeAvailability();
      }
      lastUserIdRef.current = nextUserId;
      setSession(session);
      setUser(session?.user ?? null);
      setLoading(false);
    }).catch(() => {
      if (!isMounted || authSeqRef.current !== initialSeq) return;
      setLoading(false);
    });

    // Listen for changes on auth state (logged in, signed out, etc.)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!isMounted) return;
      authSeqRef.current += 1;
      const nextUserId = session?.user?.id ?? null;
      if (_event === 'SIGNED_OUT') {
        clearUserDataOnSignOut();
        resetCloudPracticeAvailability();
      } else if (lastUserIdRef.current && nextUserId && lastUserIdRef.current !== nextUserId) {
        clearUserDataOnSignOut();
        resetCloudPracticeAvailability();
      }
      lastUserIdRef.current = nextUserId;
      setSession(session);
      setUser(session?.user ?? null);
      setLoading(false);
    });

    return () => {
      isMounted = false;
      subscription.unsubscribe();
    };
  }, []);

  const signOut = async () => {
    authSeqRef.current += 1;
    try {
      await supabase.auth.signOut();
    } finally {
      lastUserIdRef.current = null;
      clearUserDataOnSignOut();
      resetCloudPracticeAvailability();
    }
  };

  return (
    <AuthContext.Provider value={{ user, session, loading, signOut }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);

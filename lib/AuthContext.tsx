'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabase'
import { withRetry } from '@/lib/withTimeout'

export type UserProfile = {
  id: string
  full_name: string | null
  email: string | null
  role: 'admin' | 'call_center_agent' | string
  is_active: boolean
  must_change_password: boolean
}

type AuthState = {
  session: Session | null
  profile: UserProfile | null
  loading: boolean
  isAdmin: boolean
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthState>({
  session: null,
  profile: null,
  loading: true,
  isAdmin: false,
  signOut: async () => {},
})

// Routes reachable without a logged-in session
const PUBLIC_ROUTES = ['/login']

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<UserProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const [profileError, setProfileError] = useState(false)
  const router = useRouter()
  const pathname = usePathname()

  useEffect(() => {
    let active = true
    let generation = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const { data: sub } = supabase.auth.onAuthStateChange((_event, newSession) => {
      const current = ++generation
      if (timer) clearTimeout(timer)
      setSession(newSession)
      setProfileError(false)
      if (!newSession) {
        setProfile(null)
        setLoading(false)
        return
      }

      // Supabase runs auth callbacks while its session lock is held. Start
      // database work on the next task so it can read the new access token.
      setLoading(true)
      timer = setTimeout(async () => {
        try {
          const { data, error } = await withRetry(
            () => supabase.from('user_profiles')
              .select('id, full_name, email, role, is_active, must_change_password')
              .eq('id', newSession.user.id).single(),
            12000, 2,
          )
          if (error) throw error
          if (active && current === generation) setProfile(data as UserProfile)
        } catch {
          if (active && current === generation) {
            setProfile(null)
            setProfileError(true)
          }
        } finally {
          if (active && current === generation) setLoading(false)
        }
      }, 0)
    })

    return () => {
      active = false
      generation++
      if (timer) clearTimeout(timer)
      sub.subscription.unsubscribe()
    }
  }, [])

  // Client-side route guard — every page in this app fetches its own data
  // client-side via RLS-protected Supabase calls, so real enforcement lives
  // at the database layer; this just keeps unauthenticated users out of the
  // page shell and bounces them to /login.
  useEffect(() => {
    if (loading) return
    const isPublic = PUBLIC_ROUTES.includes(pathname)
    if (!session && !isPublic) {
      router.replace('/login')
    } else if (session && profile?.must_change_password && pathname !== '/change-password') {
      router.replace('/change-password')
    } else if (session && isPublic) {
      router.replace('/')
    }
  }, [loading, session, profile, pathname, router])

  async function signOut() {
    await supabase.auth.signOut()
    router.replace('/login')
  }

  const isPublicRoute = PUBLIC_ROUTES.includes(pathname)
  const canRenderProtectedRoute = !loading && Boolean(session && profile)

  return (
    <AuthContext.Provider
      value={{ session, profile, loading, isAdmin: profile?.role === 'admin', signOut }}
    >
      {isPublicRoute || canRenderProtectedRoute ? children : profileError && session ? (
        <div className="min-h-screen flex flex-col items-center justify-center gap-3 text-sm text-slate-700" role="alert">
          <p>We could not load your account. Please try again.</p>
          <button className="rounded bg-teal-600 px-4 py-2 text-white" onClick={() => window.location.reload()}>Retry</button>
        </div>
      ) : (
        <div className="min-h-screen flex items-center justify-center text-sm text-slate-500" role="status">
          Checking your session…
        </div>
      )}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}

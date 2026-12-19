import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode
} from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AppConfig } from '@shared/ipc'
import { api } from './ipc'
import { AUTH_STORAGE_KEY, buildClient, usernameToEmail } from './supabase'
import { resetNetworkState } from './offlineClient'
import { effectivePermissions } from './perms'
import type { AppSettings, Profile } from './types'
import { t } from '@/i18n'
import {
  cacheAuthSnapshot,
  clearAuthSnapshot,
  isNetworkError,
  isOnline,
  readAuthSnapshot,
  subscribeOnline,
  withTimeout
} from './offline'

export type AuthPhase = 'booting' | 'connect' | 'schema' | 'setup' | 'login' | 'app'

interface AuthContextValue {
  phase: AuthPhase
  config: AppConfig | null
  connectionError: string | null
  profile: Profile | null
  perms: Set<string>
  settings: AppSettings
  client: SupabaseClient | null
  can: (permission: string) => boolean
  signIn: (username: string, password: string) => Promise<{ ok: boolean; error?: string }>
  signOut: () => Promise<void>
  saveConfig: (config: AppConfig) => Promise<{ ok: boolean; error?: string }>
  retryBoot: () => Promise<void>
  showConnect: () => void
  completeSetup: () => Promise<boolean>
  refreshProfile: () => Promise<boolean>
  refreshSettings: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

/**
 * The kitchen display is a passive screen: nobody touches it for hours, so the
 * idle timeout must not sign it out in the middle of service.
 */
const IS_KDS_WINDOW = typeof window !== 'undefined' && window.location.hash.startsWith('#/kds')

/**
 * User id of the persisted Supabase session, even if the token has expired.
 * The offline snapshot is only trusted when it belongs to this same user.
 */
function storedSessionUserId(): string | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as {
      access_token?: string
      refresh_token?: string
      user?: { id?: string }
    }
    if (!(parsed.access_token || parsed.refresh_token)) return null
    return parsed.user?.id ?? null
  } catch {
    return null
  }
}

async function fetchSettings(c: SupabaseClient): Promise<AppSettings> {
  const { data, error } = await c.from('settings').select('key, value')
  if (error) throw error
  const map: AppSettings = {}
  for (const row of data ?? []) {
    ;(map as Record<string, unknown>)[row.key] = row.value
  }
  return map
}

export function AuthProvider({ children }: { children: ReactNode }): JSX.Element {
  const [phase, setPhase] = useState<AuthPhase>('booting')
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [perms, setPerms] = useState<Set<string>>(() => new Set())
  const [settings, setSettings] = useState<AppSettings>({})
  const clientRef = useRef<SupabaseClient | null>(null)
  const profileRef = useRef<Profile | null>(null)
  const bootGen = useRef(0)
  const explicitSignOut = useRef(false)

  // The offline wrapper reads the current user id synchronously (cache keys,
  // outbox entries), so the ref is updated at the same moment as the state.
  const applyProfile = useCallback((next: Profile | null): void => {
    profileRef.current = next
    setProfile(next)
  }, [])

  const loadProfile = useCallback(async (c: SupabaseClient, uid: string): Promise<boolean> => {
    try {
      const { data: prof, error: profError } = await c
        .from('profiles')
        .select('*')
        .eq('id', uid)
        .maybeSingle()
      if (profError) throw profError
      if (!prof) return false
      if (!(prof as Profile).is_active) {
        await c.auth.signOut().catch(() => undefined)
        applyProfile(null)
        setPerms(new Set())
        await clearAuthSnapshot()
        return false
      }
      const { data: overrides, error: permError } = await c
        .from('user_permissions')
        .select('permission, allowed')
        .eq('user_id', uid)
      if (permError) throw permError
      const nextPerms = effectivePermissions(
        (prof as Profile).role,
        (overrides ?? []) as { permission: string; allowed: boolean }[]
      )
      let nextSettings: AppSettings = {}
      try {
        nextSettings = await fetchSettings(c)
      } catch {
        // Offline without a cached settings query: keep the last snapshot so
        // tax and printer configuration do not silently reset to defaults.
        nextSettings = (await readAuthSnapshot())?.settings ?? {}
      }
      applyProfile(prof as Profile)
      setPerms(nextPerms)
      setSettings(nextSettings)
      void cacheAuthSnapshot({ profile: prof as Profile, perms: [...nextPerms], settings: nextSettings })
      return true
    } catch (err) {
      if (!isNetworkError(err)) throw err
      const cached = await readAuthSnapshot()
      if (cached && cached.profile.id === uid) {
        applyProfile(cached.profile)
        setPerms(new Set(cached.perms))
        setSettings(cached.settings)
        return true
      }
      throw err
    }
  }, [applyProfile])

  const boot = useCallback(async (): Promise<void> => {
    const gen = ++bootGen.current
    // A manual retry should not be held back by the offline cooldown of a
    // previous failed request.
    resetNetworkState()
    setPhase('booting')
    setConnectionError(null)

    let cfg: AppConfig | null = null
    try {
      cfg = await api.config.get()
    } catch {
      cfg = null
    }
    if (!cfg || !cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      const envUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined
      const envKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined
      if (envUrl && envKey) cfg = { supabaseUrl: envUrl, supabaseAnonKey: envKey }
    }
    if (gen !== bootGen.current) return

    if (!cfg || !cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      setConfig(null)
      setPhase('connect')
      return
    }
    setConfig(cfg)
    const c = buildClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
      userId: () => profileRef.current?.id ?? null
    })
    clientRef.current = c

    // Never send a configured terminal back to the connection screen just
    // because the internet is down: resume the cached session, or at worst the
    // login screen (which keeps the saved URL/key).
    const resumeFromCache = async (): Promise<boolean> => {
      const cached = await readAuthSnapshot()
      const sessionUser = storedSessionUserId()
      const restored = !!cached && !!sessionUser && cached.profile.id === sessionUser
      if (gen !== bootGen.current) return restored
      if (restored && cached) {
        applyProfile(cached.profile)
        setPerms(new Set(cached.perms))
        setSettings(cached.settings)
      } else {
        applyProfile(null)
      }
      setPhase(restored ? 'app' : 'login')
      return restored
    }

    if (!isOnline()) {
      await resumeFromCache()
      return
    }

    try {
      const probe = await withTimeout(Promise.resolve(c.rpc('instance_status')), 8_000)
      if (gen !== bootGen.current) return
      if (probe.error) {
        const err = probe.error as { code?: string; message?: string; status?: number }
        const missing =
          err.code === 'PGRST202' ||
          /could not find the function|does not exist/i.test(err.message ?? '')
        if (missing) {
          setPhase('schema')
          return
        }
        // A paused/unreachable project is treated like being offline and
        // resumes from cache. A credential-level error (bad URL/key) goes to
        // the login screen with the error and an explicit way back to the
        // connection settings.
        if (isNetworkError(probe.error)) {
          await resumeFromCache()
          return
        }
        setConnectionError(err.message ?? String(probe.error))
        setPhase('login')
        return
      }
      const status = probe.data as { has_users?: boolean }
      const { data: sess } = await c.auth.getSession()
      if (gen !== bootGen.current) return

      if (sess.session) {
        const ok = await loadProfile(c, sess.session.user.id)
        if (gen !== bootGen.current) return
        setPhase(ok ? 'app' : 'setup')
      } else {
        setPhase(status?.has_users ? 'login' : 'setup')
      }
    } catch (err) {
      if (gen !== bootGen.current) return
      if (isNetworkError(err)) {
        await resumeFromCache()
        return
      }
      setConnectionError(String((err as Error)?.message ?? err))
      await resumeFromCache()
    }
  }, [applyProfile, loadProfile])

  useEffect(() => {
    void boot()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const c = clientRef.current
    if (!c) return
    const { data: sub } = c.auth.onAuthStateChange((event) => {
      if (event !== 'SIGNED_OUT') return
      if (explicitSignOut.current) return
      // A dropped connection (or a failed refresh while it is down) must not
      // end a cashier's session mid-shift; the cached profile keeps the POS
      // usable and the next boot/login revalidates once the network is back.
      if (!isOnline()) return
      void clearAuthSnapshot()
      applyProfile(null)
      setPerms(new Set())
      setPhase((p) => (p === 'connect' || p === 'schema' || p === 'booting' ? p : 'login'))
    })
    return () => sub.subscription.unsubscribe()
  }, [applyProfile, config?.supabaseUrl, config?.supabaseAnonKey])

  const signIn = useCallback(
    async (username: string, password: string): Promise<{ ok: boolean; error?: string }> => {
      const c = clientRef.current
      if (!c) return { ok: false, error: t('common.notConnected') }
      if (!isOnline()) return { ok: false, error: t('common.offline') }
      const name = username.trim().toLowerCase()
      const logLogin = (success: boolean): void => {
        // Auditing must never break or hang the login itself.
        void c.rpc('log_login', { p_username: name, p_success: success })
          .then(() => undefined, () => undefined)
      }
      try {
        const { data, error } = await c.auth.signInWithPassword({
          email: usernameToEmail(username),
          password
        })
        if (error || !data.user) {
          logLogin(false)
          return { ok: false, error: t('login.bad') }
        }
        const ok = await loadProfile(c, data.user.id)
        if (!ok) {
          await c.auth.signOut().catch(() => undefined)
          logLogin(false)
          return { ok: false, error: t('login.noProfile') }
        }
        setPhase('app')
        logLogin(true)
        return { ok: true }
      } catch {
        // Network failure during sign-in or profile load is NOT a bad password.
        // Log the attempt and surface a distinguishable connection error.
        logLogin(false)
        return { ok: false, error: t('common.notConnected') }
      }
    },
    [loadProfile]
  )

  const signOut = useCallback(async (): Promise<void> => {
    explicitSignOut.current = true
    try {
      const c = clientRef.current
      if (c) {
        try {
          await c.auth.signOut()
        } catch {
          // No network: still drop the local session so the terminal locks.
          await c.auth.signOut({ scope: 'local' }).catch(() => undefined)
        }
      }
      await clearAuthSnapshot()
      applyProfile(null)
      setPerms(new Set())
      setPhase('login')
    } finally {
      explicitSignOut.current = false
    }
  }, [applyProfile])

  const saveConfig = useCallback(
    async (next: AppConfig): Promise<{ ok: boolean; error?: string }> => {
      const res = await api.config.set(next)
      if (!res.ok) return { ok: false, error: res.error }
      setConfig(next)
      await boot()
      return { ok: true }
    },
    [boot]
  )

  const showConnect = useCallback((): void => setPhase('connect'), [])

  const completeSetup = useCallback(async (): Promise<boolean> => {
    const c = clientRef.current
    if (!c) return false
    try {
      const { data: sess } = await c.auth.getSession()
      if (!sess.session) return false
      const ok = await loadProfile(c, sess.session.user.id)
      if (ok) setPhase('app')
      return ok
    } catch {
      return false
    }
  }, [loadProfile])

  const refreshProfile = useCallback(async (): Promise<boolean> => {
    const c = clientRef.current
    if (!c) return false
    try {
      const { data: sess } = await c.auth.getSession()
      if (!sess.session) return false
      return await loadProfile(c, sess.session.user.id)
    } catch {
      return false
    }
  }, [loadProfile])

  const refreshSettings = useCallback(async (): Promise<void> => {
    const c = clientRef.current
    if (!c) return
    try {
      setSettings(await fetchSettings(c))
    } catch {
      // Offline: keep the settings already on screen.
    }
  }, [])

  // Coming back online revalidates the session and pulls fresh settings.
  useEffect(() => {
    if (phase !== 'app') return
    return subscribeOnline(() => {
      if (!isOnline()) return
      void refreshProfile()
      void refreshSettings()
    })
  }, [phase, refreshProfile, refreshSettings])

  const can = useCallback((permission: string) => perms.has(permission), [perms])

  useEffect(() => {
    if (phase !== 'app' || IS_KDS_WINDOW) return
    const c = clientRef.current
    if (!c) return
    let last = Date.now()
    const bump = (): void => {
      last = Date.now()
    }
    const events = ['mousedown', 'keydown', 'touchstart', 'wheel']
    events.forEach((e) => window.addEventListener(e, bump, { passive: true }))
    // A full shift is the default; operators can lower it from Settings. The
    // check never signs anyone out while the connection is down, otherwise a
    // network outage would look like an idle timeout.
    const minutes = settings.session?.timeout_minutes ?? 480
    const timer = setInterval(() => {
      if (!isOnline()) return
      void c.auth.getSession().then(
        ({ data }) => {
          if (!data.session || Date.now() - last > minutes * 60_000) void signOut()
        },
        () => undefined
      )
    }, 30_000)
    return () => {
      events.forEach((e) => window.removeEventListener(e, bump))
      clearInterval(timer)
    }
  }, [phase, settings.session?.timeout_minutes, signOut])

  const value: AuthContextValue = {
    phase,
    config,
    connectionError,
    profile,
    perms,
    settings,
    client: clientRef.current,
    can,
    signIn,
    signOut,
    saveConfig,
    retryBoot: boot,
    showConnect,
    completeSetup,
    refreshProfile,
    refreshSettings
  }

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth outside AuthProvider')
  return ctx
}

export function useDb(): SupabaseClient {
  const { client } = useAuth()
  if (!client) throw new Error('SUPABASE_NOT_READY')
  return client
}

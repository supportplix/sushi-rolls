import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { wrapOfflineClient } from './offlineClient'

/** localStorage key of the persisted Supabase session (shared by all windows). */
export const AUTH_STORAGE_KEY = 'sushi-rolls-auth'

export function buildClient(
  url: string,
  anonKey: string,
  options: { userId?: () => string | null } = {}
): SupabaseClient {
  const client = createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      storageKey: AUTH_STORAGE_KEY,
      detectSessionInUrl: false
    },
    realtime: {
      params: { eventsPerSecond: 5 }
    },
    global: {
      headers: { 'x-app': 'sushi-rolls-desktop' }
    }
  })
  // Offline-first behavior (read cache + replayable write queue) wraps the raw
  // client; auth, realtime and storage pass through untouched.
  return wrapOfflineClient(client, { userId: options.userId })
}

export const AUTH_EMAIL_DOMAIN = 'sushirolls.local'

export function usernameToEmail(username: string): string {
  return `${username.trim().toLowerCase()}@${AUTH_EMAIL_DOMAIN}`
}

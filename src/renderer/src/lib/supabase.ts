import { createClient, type SupabaseClient } from '@supabase/supabase-js'

export function buildClient(url: string, anonKey: string): SupabaseClient {
  return createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      storageKey: 'sushi-rolls-auth',
      detectSessionInUrl: false
    },
    realtime: {
      params: { eventsPerSecond: 5 }
    },
    global: {
      headers: { 'x-app': 'sushi-rolls-desktop' }
    }
  })
}

export const AUTH_EMAIL_DOMAIN = 'sushirolls.local'

export function usernameToEmail(username: string): string {
  return `${username.trim().toLowerCase()}@${AUTH_EMAIL_DOMAIN}`
}

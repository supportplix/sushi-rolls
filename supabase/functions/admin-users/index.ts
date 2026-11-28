// SUSHI ROLLS admin user management (runs with the service role).
// Deploy: supabase functions deploy admin-users
//
// Actions: create | update | reset_password | delete
// Only callers with users.manage (owner / super_admin / explicit override) pass.
// users.manage is NOT a licence to mint a privileged account: a role may only
// be assigned when its rank is <= the caller's own role rank. owner and
// super_admin are the only roles allowed to create/assign owner or super_admin.

import { createClient } from 'npm:@supabase/supabase-js@2'

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''

function corsHeaders(req: Request): Record<string, string> {
  // The desktop renderer runs from file:// (Origin: null); everything else
  // must share the project's Supabase host. No wildcard CORS.
  let allowed = 'null'
  const origin = req.headers.get('Origin')
  if (origin && origin !== 'null') {
    try {
      if (new URL(origin).host === new URL(supabaseUrl).host) allowed = origin
    } catch {
      // keep the file:// default
    }
  }
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Expose-Headers': 'x-request-id',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin'
  }
}

const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(req), 'Content-Type': 'application/json' } })

// Never leak raw PostgREST/Auth messages to the renderer; log server-side.
const fail = (req: Request, code: string, err?: unknown): Response => {
  if (err !== undefined) console.error('[admin-users]', code, err)
  return json(req, { error: code }, 400)
}

const EMAIL_DOMAIN = 'sushirolls.local'

// Mirrors public._role_rank() in migration 20261128000000. owner and
// super_admin intentionally share the top rank so either can appoint the other.
const ROLE_RANK: Record<string, number> = {
  super_admin: 100,
  owner: 100,
  general_manager: 70,
  branch_manager: 60,
  inventory_manager: 40,
  accountant: 40,
  cashier: 30,
  waiter: 20,
  kitchen: 20
}

const canAssignRole = (callerRole: string, targetRole: string): boolean => {
  const callerRank = ROLE_RANK[callerRole] ?? -1
  const targetRank = ROLE_RANK[targetRole] ?? -1
  return targetRank >= 0 && callerRank >= targetRank
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) })

  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

    const authHeader = req.headers.get('Authorization') ?? ''
    const caller = createClient(url, anon, { global: { headers: { Authorization: authHeader } } })
    const { data: userData, error: userErr } = await caller.auth.getUser()
    if (userErr || !userData.user) return json(req, { error: 'UNAUTHORIZED' }, 401)

    const admin = createClient(url, service)
    const { data: profile } = await admin
      .from('profiles')
      .select('role, is_active')
      .eq('id', userData.user.id)
      .maybeSingle()
    if (!profile || !profile.is_active) return json(req, { error: 'UNAUTHORIZED' }, 401)

    let allowed = profile.role === 'super_admin' || profile.role === 'owner'
    if (!allowed) {
      const { data: override } = await admin
        .from('user_permissions')
        .select('allowed')
        .eq('user_id', userData.user.id)
        .eq('permission', 'users.manage')
        .maybeSingle()
      allowed = override?.allowed === true
    }
    if (!allowed) return json(req, { error: 'PERMISSION_DENIED' }, 403)

    const body = await req.json()
    const action = String(body.action ?? '')

    if (action === 'create') {
      const username = String(body.username ?? '').trim().toLowerCase()
      const fullName = String(body.full_name ?? '').trim()
      const password = String(body.password ?? '')
      const role = String(body.role ?? 'cashier')
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return json(req, { error: 'INVALID_USERNAME' }, 400)
      if (password.length < 6) return json(req, { error: 'WEAK_PASSWORD' }, 400)
      if (!canAssignRole(profile.role, role)) return json(req, { error: 'ROLE_NOT_ASSIGNABLE' }, 403)

      const { data: created, error } = await admin.auth.admin.createUser({
        email: `${username}@${EMAIL_DOMAIN}`,
        password,
        email_confirm: true,
        user_metadata: { username, full_name: fullName }
      })
      if (error) return fail(req, 'CREATE_USER_FAILED', error)

      const { error: profErr } = await admin.from('profiles').insert({
        id: created.user.id,
        username,
        full_name: fullName || username,
        role
      })
      if (profErr) {
        await admin.auth.admin.deleteUser(created.user.id)
        return fail(req, 'PROFILE_CREATE_FAILED', profErr)
      }
      return json(req, { ok: true, id: created.user.id })
    }

    const targetId = String(body.id ?? '')
    if (!targetId) return json(req, { error: 'MISSING_ID' }, 400)

    // A users.manage override must not be a licence to take over a more
    // privileged account (password reset, deactivation or profile edits).
    const { data: target } = await admin
      .from('profiles')
      .select('role')
      .eq('id', targetId)
      .maybeSingle()
    if (!target) return json(req, { error: 'USER_NOT_FOUND' }, 404)
    if (!canAssignRole(profile.role, target.role)) return json(req, { error: 'TARGET_NOT_MANAGEABLE' }, 403)
    if (body.is_active !== undefined && typeof body.is_active !== 'boolean') {
      return json(req, { error: 'INVALID_IS_ACTIVE' }, 400)
    }
    const isActive = body.is_active as boolean | undefined
    if (targetId === userData.user.id && isActive === false) {
      return json(req, { error: 'CANNOT_DEACTIVATE_SELF' }, 400)
    }

    if (action === 'update') {
      const patch: Record<string, unknown> = {}
      if (body.full_name !== undefined) patch.full_name = String(body.full_name)
      if (body.role !== undefined) {
        const role = String(body.role)
        if (!canAssignRole(profile.role, role)) return json(req, { error: 'ROLE_NOT_ASSIGNABLE' }, 403)
        patch.role = role
      }
      if (isActive !== undefined) patch.is_active = isActive
      if (Object.keys(patch).length > 0) {
        const { error } = await admin.from('profiles').update(patch).eq('id', targetId)
        if (error) return fail(req, 'PROFILE_UPDATE_FAILED', error)
      }
      if (body.password !== undefined && body.password !== '') {
        const password = String(body.password)
        if (password.length < 6) return json(req, { error: 'WEAK_PASSWORD' }, 400)
        const { error } = await admin.auth.admin.updateUserById(targetId, { password })
        if (error) return fail(req, 'PASSWORD_UPDATE_FAILED', error)
      }
      if (isActive !== undefined) {
        const { error: banError } = await admin.auth.admin.updateUserById(targetId, {
          ban_duration: isActive ? 'none' : '876000h'
        })
        if (banError) return fail(req, 'ACCOUNT_STATUS_FAILED', banError)
        if (isActive === false) {
          const { error: permError } = await admin.from('user_permissions').delete().eq('user_id', targetId)
          if (permError) return fail(req, 'PERMISSION_CLEAR_FAILED', permError)
        }
      }
      return json(req, { ok: true })
    }

    if (action === 'reset_password') {
      const password = String(body.password ?? '')
      if (password.length < 6) return json(req, { error: 'WEAK_PASSWORD' }, 400)
      const { error } = await admin.auth.admin.updateUserById(targetId, { password })
      if (error) return fail(req, 'PASSWORD_RESET_FAILED', error)
      return json(req, { ok: true })
    }

    if (action === 'delete') {
      if (profile.role !== 'super_admin' && profile.role !== 'owner') {
        return json(req, { error: 'PERMISSION_DENIED' }, 403)
      }
      if (targetId === userData.user.id) return json(req, { error: 'CANNOT_DELETE_SELF' }, 400)
      const { error } = await admin.auth.admin.deleteUser(targetId)
      if (error) return fail(req, 'USER_DELETE_FAILED', error)
      return json(req, { ok: true })
    }

    return json(req, { error: 'UNKNOWN_ACTION' }, 400)
  } catch (err) {
    console.error('[admin-users] INTERNAL_ERROR', err)
    return json(req, { error: 'INTERNAL_ERROR' }, 500)
  }
})

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Regression guards for the release-blocking fixes. These are intentionally
// static assertions: they fail loudly if a future edit silently reintroduces
// a data-loss or release-gate regression.

const read = (relative: string): string => readFileSync(resolve(process.cwd(), relative), 'utf8')

describe('database release invariants', () => {
  const schema = read('supabase/schema.sql')
  const runner = read('supabase/apply-migrations.sql')
  const migration = read('supabase/migrations/20261128120000_cancel_refund_and_attendance_guard.sql')

  it('defines _role_rank in the baseline before the profile guard uses it', () => {
    const def = schema.indexOf('function public._role_rank(')
    const use = schema.indexOf('public._role_rank(old.role)')
    expect(def).toBeGreaterThan(-1)
    expect(use).toBeGreaterThan(def)
  })

  it('applies every migration exactly once and in ascending order', () => {
    const listed = [...runner.matchAll(/^\\i\s+supabase\/migrations\/(\S+\.sql)\s*$/gm)].map((m) => m[1])
    expect(listed).toEqual([...listed].sort())
    expect(new Set(listed).size).toBe(listed.length)
    expect(listed).toContain('20261128120000_cancel_refund_and_attendance_guard.sql')
  })

  it('reverses the payment ledger when a paid order is cancelled', () => {
    expect(migration).toContain("insert into refunds")
    expect(migration).toContain("-v_outstanding")
    expect(migration).toContain("payment_status = 'refunded'")
    expect(migration).toContain('set search_path = public, pg_temp')
  })

  it('keeps attendance history when an employee is deactivated', () => {
    expect(migration).toContain('on delete restrict')
    expect(migration).toContain('trg_audit_attendance_delete')
    const zkteco = read('src/renderer/src/lib/zkteco.ts')
    expect(zkteco).not.toContain("db.from('employees').delete()")
    expect(zkteco).toContain("{ is_active: false }")
  })
})

describe('release gate invariants', () => {
  it('never publishes from a manual workflow dispatch', () => {
    const yml = read('.github/workflows/release.yml')
    const releaseJob = yml.slice(yml.indexOf('  release:'))
    expect(releaseJob).toMatch(/if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/)
  })

  it('requires both signing secrets', () => {
    const yml = read('.github/workflows/release.yml')
    expect(yml).toContain('CSC_LINK: ${{ secrets.CSC_LINK }}')
    expect(yml).toContain('CSC_KEY_PASSWORD: ${{ secrets.CSC_KEY_PASSWORD }}')
    expect(yml).toContain('CSC_KEY_PASSWORD secret is required')
  })

  it('never lets the CI verification build attempt a publish', () => {
    const yml = read('.github/workflows/release.yml')
    expect(yml).toContain('npx electron-builder --win nsis --dir --publish never')
  })

  it('keeps auto-update working for unsigned builds when no certificate is configured', () => {
    const yml = read('.github/workflows/release.yml')
    const afterPack = read('build/afterPack.js')
    const builder = read('electron-builder.yml')
    expect(yml).toContain('SUSHI_UNSIGNED_RELEASE')
    expect(afterPack).toContain("process.env.SUSHI_UNSIGNED_RELEASE === 'true'")
    expect(builder).toContain('releaseType: release')
  })

  it('does not allow inline scripts in the renderer CSP', () => {
    const html = read('src/renderer/index.html')
    const csp = html.match(/content="([^"]+)"/)?.[1] ?? ''
    const scriptSrc = csp.split(';').find((part) => part.trim().startsWith('script-src')) ?? ''
    expect(scriptSrc).not.toContain('unsafe-inline')
  })
})

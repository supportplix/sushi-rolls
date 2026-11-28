import { TriangleAlert } from 'lucide-react'
import { humanError } from '@/lib/errors'
import { t } from '@/i18n'
import { cn } from '@/lib/cn'

/** Visible, announced replacement for misleading empty/zero states on query failure. */
export function ErrorBanner({
  errors,
  onRetry,
  className
}: {
  errors: (string | null | undefined)[]
  onRetry?: () => void
  className?: string
}): JSX.Element | null {
  const messages = [...new Set(errors.filter(Boolean).map((error) => humanError(error as string)))]
  if (messages.length === 0) return null

  return (
    <div
      role="alert"
      className={cn(
        'mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-brand-red/30 bg-brand-red/10 px-4 py-3 text-xs font-semibold text-brand-redSoft',
        className
      )}
    >
      <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
      <strong>{t('common.loadFailed')}</strong>
      <span className="min-w-0 flex-1">{messages.join(' ')}</span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-lg border border-brand-red/30 px-2.5 py-1 text-[11px] font-bold transition hover:bg-brand-red/15"
        >
          {t('common.refresh')}
        </button>
      )}
    </div>
  )
}

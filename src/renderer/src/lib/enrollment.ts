export type EnrollmentUiState = 'preparing' | 'pending' | 'scanning' | 'completed' | 'error'

/**
 * Live watch enrollments use a bridge-local command id that is never written
 * to device_commands, so the dialog must prefer the streamed bridge status.
 * Kept pure and in a separate module so the "stuck on preparing" regression is
 * covered by a unit test.
 */
export function enrollmentUiState(input: {
  error: string | null
  liveStep: string | null
  commandStatus: string | null | undefined
  hasCommand: boolean
}): EnrollmentUiState {
  const { error, liveStep, commandStatus, hasCommand } = input
  if (error) return 'error'
  if (liveStep === 'enrolled' || liveStep === 'completed') return 'completed'
  if (liveStep === 'failed' || liveStep === 'cancelled' || liveStep === 'timed_out') return 'error'
  if (liveStep === 'awaiting_scan' || liveStep === 'scanning' || liveStep === 'processing') return 'scanning'
  if (liveStep === 'starting') return 'pending'
  if (!hasCommand) return 'preparing'
  if (commandStatus === 'pending') return 'pending'
  if (commandStatus === 'processing') return 'scanning'
  if (commandStatus === 'completed') return 'completed'
  if (commandStatus === 'failed' || commandStatus === 'cancelled') return 'error'
  return 'pending'
}

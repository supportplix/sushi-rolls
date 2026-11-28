import { describe, expect, it } from 'vitest'
import { enrollmentUiState } from '../src/renderer/src/lib/enrollment'

const base = { error: null, liveStep: null, commandStatus: null, hasCommand: false }

describe('enrollmentUiState', () => {
  it('does not stay on "preparing" once the bridge streams an awaiting_scan step', () => {
    // This was the production bug: a watch enrollment has no device_commands
    // row, so waiting for one kept the dialog spinning after a successful scan.
    expect(enrollmentUiState({ ...base, liveStep: 'awaiting_scan' })).toBe('scanning')
    expect(enrollmentUiState({ ...base, liveStep: 'starting' })).toBe('pending')
  })

  it('shows success and failure from the streamed step', () => {
    expect(enrollmentUiState({ ...base, liveStep: 'enrolled' })).toBe('completed')
    expect(enrollmentUiState({ ...base, liveStep: 'completed' })).toBe('completed')
    expect(enrollmentUiState({ ...base, liveStep: 'failed' })).toBe('error')
    expect(enrollmentUiState({ ...base, liveStep: 'cancelled' })).toBe('error')
    expect(enrollmentUiState({ ...base, liveStep: 'timed_out' })).toBe('error')
  })

  it('keeps the legacy device_commands fallback for queued enrollments', () => {
    expect(enrollmentUiState({ ...base, hasCommand: true, commandStatus: 'pending' })).toBe('pending')
    expect(enrollmentUiState({ ...base, hasCommand: true, commandStatus: 'processing' })).toBe('scanning')
    expect(enrollmentUiState({ ...base, hasCommand: true, commandStatus: 'completed' })).toBe('completed')
    expect(enrollmentUiState({ ...base, hasCommand: true, commandStatus: 'failed' })).toBe('error')
    expect(enrollmentUiState(base)).toBe('preparing')
  })

  it('gives an explicit error priority', () => {
    expect(enrollmentUiState({ ...base, error: 'DEVICE_NOT_CONNECTED', liveStep: 'enrolled' })).toBe('error')
  })
})

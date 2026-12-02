// @vitest-environment jsdom
/** Schema-declared credential editing without adapter-specific model settings. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { ProviderEditor } from '../src/client/ProviderEditor.tsx'
import { createModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

afterEach(cleanup)

function namespace(path: readonly string[], field: Schema = Schema.string().role('credential-ref').volatile()): SettingsNamespaceView {
  const profile = Schema.object({ apiKeyEnv: field, launcher: Schema.string().required() })
  const root = path.length === 0 ? profile : Schema.object({ profiles: Schema.dict(profile) })
  const value = { apiKeyEnv: 'TEAM_NATIVE_CREDENTIAL', launcher: 'configured-by-owner' }
  return {
    ns: 'llm-fixture-native-instance',
    schema: JSON.parse(JSON.stringify(root.toJSON())) as JsonValue,
    value: path.length === 0 ? value : { profiles: { fixture: value } },
    base: path.length === 0 ? value : { profiles: { fixture: value } },
    user: {}, autoGenerate: true, applies: 'live', secrets: [], revision: 7,
  }
}

function fixture(view: SettingsNamespaceView, path: readonly string[], saved = false, readOnly = false) {
  const set = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
  const unset = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
  const mutate = vi.fn(() => Promise.resolve({ ok: true as const, value: view }))
  const discoverModels = vi.fn(() => Promise.resolve({ ok: true as const, value: [] }))
  const context = Object.assign(new Context(), {
    remote: { credentials: { set, unset }, settings: { mutate }, llm: { discoverModels } },
  })
  const closed = vi.fn()
  render(<ProviderEditor provider="fixture-native" displayName="Fixture native"
    namespace={view} settingsPath={path} schema={settingsSchema}
    operations={createModelsOperations(context)} t={key => en[key]} readOnly={readOnly} onClose={closed}
    credential={saved
      ? { configured: true, source: 'file', writable: true, masked: '••••••••' }
      : { configured: false, writable: true }} />)
  return { set, unset, mutate, discoverModels, closed }
}

it.each([{ path: [] }, { path: ['profiles', 'fixture'] }])('stores a declared named credential at profile path $path without editing settings', async ({ path }) => {
  const writes = fixture(namespace(path), path)
  expect(screen.queryByText(en.customized)).toBeNull()
  expect(screen.queryByLabelText(en.baseUrl)).toBeNull()
  expect(screen.queryByText(en.advancedHint)).toBeNull()
  const input = screen.getByLabelText<HTMLInputElement>(en.keyInput)
  expect(input.placeholder).toContain('TEAM_NATIVE_CREDENTIAL')
  fireEvent.change(input, { target: { value: '  fixture-literal  ' } })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(writes.closed).toHaveBeenCalledWith(true) })
  expect(writes.set).toHaveBeenCalledExactlyOnceWith('TEAM_NATIVE_CREDENTIAL', 'fixture-literal')
  expect(writes.mutate).not.toHaveBeenCalled()
  expect(writes.discoverModels).not.toHaveBeenCalled()
})

it('removes the saved named credential without changing its reference or provider settings', async () => {
  const writes = fixture(namespace([]), [], true)
  fireEvent.keyDown(screen.getByLabelText(en.keyInput), { key: 'Delete' })
  fireEvent.click(screen.getByRole('button', { name: en.apply }))
  await waitFor(() => { expect(writes.closed).toHaveBeenCalledWith(true) })
  expect(writes.unset).toHaveBeenCalledExactlyOnceWith('TEAM_NATIVE_CREDENTIAL')
  expect(writes.set).not.toHaveBeenCalled()
  expect(writes.mutate).not.toHaveBeenCalled()
})

it.each([Schema.string(), Schema.string().role('secret')])('keeps an unrecognized credential field in the advanced hint', (field) => {
  fixture(namespace([], field), [])
  expect(screen.queryByLabelText(en.keyInput)).toBeNull()
  expect(screen.getByText(content => content.includes(en.advancedHint))).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.apply }).disabled).toBe(true)
})

it('requires the profile to name the credential its adapter reads', () => {
  const view = namespace([])
  fixture({ ...view, value: { launcher: 'configured-by-owner' } }, [])
  expect(screen.queryByLabelText(en.keyInput)).toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.apply }).disabled).toBe(true)
})

it('keeps the credential input and apply action disabled for read-only settings', () => {
  fixture(namespace([]), [], false, true)
  expect(screen.getByLabelText<HTMLInputElement>(en.keyInput).disabled).toBe(true)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: en.apply }).disabled).toBe(true)
})

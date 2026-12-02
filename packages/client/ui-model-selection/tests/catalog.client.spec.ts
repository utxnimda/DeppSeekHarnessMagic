import type { ModelCatalog } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { describe, expect, it, vi } from 'vitest'
import { ModelCatalogDirectory } from '../src/client/catalog.ts'

const catalog = (model: string): ModelCatalog => ({
  default: { provider: 'fixture', model },
  routableProviders: ['fixture'],
  groups: [{ id: 'fixture', name: 'Fixture', models: [{ id: model, name: model }] }],
  failures: [],
})

function directory(models: () => Promise<unknown>): ModelCatalogDirectory {
  // The providing plugin's context, scripted down to the one method it calls.
  return new ModelCatalogDirectory({ remote: { session: { modelCatalog: models } } } as never)
}

describe('ModelCatalogDirectory', () => {
  it('refreshes a ready catalog while sharing the request and retaining available models', async () => {
    const refreshed = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockReturnValueOnce(refreshed.promise)
    const subject = directory(models)
    await subject.load()
    await expect(subject.load()).resolves.toEqual(catalog('old'))
    expect(models).toHaveBeenCalledTimes(1)

    const request = subject.load({ refresh: true })
    expect(subject.load()).toBe(request)
    expect(subject.load({ refresh: true })).toBe(request)
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('old'), status: 'loading', error: null })
    refreshed.resolve({ ok: true, value: catalog('new') })
    await expect(request).resolves.toEqual(catalog('new'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('new'), status: 'ready', error: null })
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('queries the Host again when retrying a partially failed catalog', async () => {
    const partial: ModelCatalog = {
      ...catalog('available'),
      failures: [{ id: 'offline', name: 'Offline provider', message: 'try again' }],
    }
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: partial })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)
    await subject.load()
    await expect(subject.load()).resolves.toEqual(partial)
    expect(models).toHaveBeenCalledTimes(1)

    await expect(subject.load({ refresh: true })).resolves.toEqual(catalog('recovered'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('recovered'), status: 'ready', error: null })
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('retains available models after a failed manual refresh and permits another refresh', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockRejectedValueOnce(new Error('refresh offline'))
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)
    await subject.load()

    await expect(subject.load({ refresh: true })).rejects.toThrow('refresh offline')
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('old'), status: 'error', error: 'refresh offline' })
    await expect(subject.load({ refresh: true })).resolves.toEqual(catalog('recovered'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('recovered'), status: 'ready', error: null })
    expect(models).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['success', 'stale-first'],
    ['failure', 'stale-first'],
    ['success', 'fresh-first'],
    ['failure', 'fresh-first'],
  ] as const)('isolates an invalidated manual refresh: %s, %s', async (outcome, order) => {
    const staleResponse = Promise.withResolvers<unknown>()
    const freshResponse = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockReturnValueOnce(staleResponse.promise)
      .mockReturnValueOnce(freshResponse.promise)
    const subject = directory(models)
    await subject.load()
    const stale = subject.load({ refresh: true })
    const staleResult = outcome === 'success'
      ? expect(stale).resolves.toEqual(catalog('stale'))
      : expect(stale).rejects.toThrow('stale failure')

    subject.refresh()
    const fresh = subject.load()
    expect(subject.load({ refresh: true })).toBe(fresh)
    const settleStale = async (): Promise<void> => {
      if (outcome === 'success') staleResponse.resolve({ ok: true, value: catalog('stale') })
      else staleResponse.reject(new Error('stale failure'))
      await staleResult
    }
    const settleFresh = async (): Promise<void> => {
      freshResponse.resolve({ ok: true, value: catalog('fresh') })
      await expect(fresh).resolves.toEqual(catalog('fresh'))
    }
    if (order === 'stale-first') {
      await settleStale()
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('old'), status: 'loading', error: null })
      expect(subject.load({ refresh: true })).toBe(fresh)
      await settleFresh()
    } else {
      await settleFresh()
      await settleStale()
    }
    expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready', error: null })
    await expect(subject.load()).resolves.toEqual(catalog('fresh'))
    expect(models).toHaveBeenCalledTimes(3)
  })

  it('shares one failing request, exposes the RPC error, and permits a retry', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({
        ok: false, error: new RemoteError('gateway/internal', 'catalog offline', {}),
      })
      .mockResolvedValueOnce({ ok: true, value: catalog('recovered') })
    const subject = directory(models)

    const first = subject.load()
    expect(subject.load()).toBe(first)
    await expect(first).rejects.toThrow('gateway/internal: catalog offline')
    expect(subject.store.getSnapshot()).toMatchObject({ status: 'error', error: 'gateway/internal: catalog offline' })
    await expect(subject.load()).resolves.toEqual(catalog('recovered'))
    expect(models).toHaveBeenCalledTimes(2)
  })

  it('does not publish a successful result from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.resolve({ ok: true, value: catalog('stale') })
    await expect(stale).resolves.toEqual(catalog('stale'))
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading' })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('does not publish a failure from an invalidated generation', async () => {
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    const models = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const subject = directory(models)

    const stale = subject.load()
    subject.resetGeneration()
    first.reject(new Error('stale failure'))
    await expect(stale).rejects.toThrow('stale failure')
    expect(subject.store.getSnapshot()).toMatchObject({ value: null, status: 'loading', error: null })
    second.resolve({ ok: true, value: catalog('fresh') })
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toMatchObject({ value: catalog('fresh'), status: 'ready' })
    })
  })

  it('contains refresh failures while retaining old data and clears it on a failed Host reset', async () => {
    const models = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: catalog('old') })
      .mockRejectedValueOnce('refresh failed')
      .mockRejectedValueOnce(new Error('reset failed'))
    const subject = directory(models)
    await subject.load()

    subject.refresh()
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toEqual({
        value: catalog('old'), status: 'error', error: 'refresh failed',
      })
    })

    subject.resetGeneration()
    await vi.waitFor(() => {
      expect(subject.store.getSnapshot()).toEqual({
        value: null, status: 'error', error: 'reset failed',
      })
    })
  })
})

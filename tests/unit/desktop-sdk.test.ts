import { describe, expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { buildDesktopSdkScript } from '../../app/Errors/desktop-sdk'
import { fingerprint, normalizeMessage } from '../../app/Errors/fingerprint'
import { buildMetadata, parseBatchEnvelope } from '../../app/Errors/payload'
import { scrubDesktopText, scrubHomePaths, scrubSecrets, scrubValue } from '../../app/Errors/scrub'

describe('desktop PII and secret scrubbing', () => {
  test('normalizes macOS, Linux, and Windows home paths to ~', () => {
    expect(scrubHomePaths('/Users/chris/Library/Caches/com.apple.Safari')).toBe('~/Library/Caches/com.apple.Safari')
    expect(scrubHomePaths('/home/alex/.cache/bun')).toBe('~/.cache/bun')
    expect(scrubHomePaths('C:\\Users\\jordan\\AppData\\Local\\Temp')).toBe('~\\AppData\\Local\\Temp')
  })

  test('redacts bearer tokens, BugHQ keys, and auth env vars', () => {
    expect(scrubSecrets('Authorization: Bearer secret_token_12345')).toBe('Authorization: Bearer [redacted]')
    expect(scrubSecrets('failed with key bughq_abc123456789')).toBe('failed with key bughq_[redacted]')
    expect(scrubSecrets('LOCALTUNNELS_AUTH_KEY=my-secret-key')).toBe('LOCALTUNNELS_AUTH_KEY=[redacted]')
  })

  test('recursively scrubs nested objects and redacts sensitive keys', () => {
    const cleaned = scrubValue({
      path: '/Users/chris/Library/Caches/Dia',
      authKey: 'super-secret',
      nested: [{ error: 'EPERM on /Users/chris/.Trash' }],
    }) as Record<string, any>
    expect(cleaned.path).toBe('~/Library/Caches/Dia')
    expect(cleaned.authKey).toBe('[redacted]')
    expect(cleaned.nested[0].error).toBe('EPERM on ~/.Trash')
  })

  test('fingerprints identical desktop errors across different user accounts into one issue', () => {
    const a = fingerprint('Error', 'EPERM: scandir /Users/chris/Library/Caches/Dia', 'Error\n    at clean (/Users/chris/app/cleaner.ts:42:5)')
    const b = fingerprint('Error', 'EPERM: scandir /Users/alex/Library/Caches/Dia', 'Error\n    at clean (/Users/alex/app/cleaner.ts:42:5)')
    expect(a).toBe(b)
    expect(normalizeMessage('failed at /Users/chris/.zcompdump')).toBe('failed at ~/.zcompdump')
  })
})

describe('batch ingest and diagnostic report metadata', () => {
  test('parses a batch envelope with shared top-level defaults', () => {
    const res = parseBatchEnvelope({
      platform: 'macos',
      release: '1.1.0+42',
      environment: 'production',
      events: [
        { type: 'DiagnosticReport', message: 'Quick Clean partial failure' },
        { message: 'VPN disconnect timed out' },
        { invalid: true },
      ],
    }, 'bughq_test_key')

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.providedKey).toBe('bughq_test_key')
    expect(res.value.events).toHaveLength(2)
    expect(res.value.events[0].body.platform).toBe('macos')
    expect(res.value.events[0].body.release).toBe('1.1.0+42')
    expect(res.value.events[1].envelope.message).toBe('VPN disconnect timed out')
  })

  test('stores scrubbed diagnostic report payloads and consent marker in metadata', () => {
    const raw = buildMetadata({
      platform: 'macos',
      consent: 'manual',
      report: {
        action: 'quick-clean',
        summary: '55 cleaned · 2 failed',
        issues: ['/Users/chris/.zcompdump · ENOTDIR'],
      },
    })
    expect(raw).not.toBeNull()
    const parsed = JSON.parse(raw!)
    expect(parsed.consent).toBe('manual')
    expect(parsed.report.action).toBe('quick-clean')
    expect(parsed.report.issues).toEqual(['~/.zcompdump · ENOTDIR'])
  })
})

describe('desktop webview SDK script', () => {
  function loadSdk(fetchImpl: (url: string, init: any) => Promise<any>) {
    const store = new Map<string, string>()
    const ctx: Record<string, any> = {
      fetch: fetchImpl,
      Date,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Math,
      RegExp,
      Promise,
      crypto: { randomUUID: () => '11111111-2222-4333-8444-555555555555' },
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v) },
      },
      addEventListener: () => {},
    }
    ctx.globalThis = ctx
    ctx.window = ctx
    runInNewContext(buildDesktopSdkScript('https://bughq.org'), ctx)
    return { sdk: ctx.BugHQDesktop, store }
  }

  test('stays silent while disabled and sends scrubbed reports when forced or opted in', async () => {
    const calls: Array<{ url: string, body: any, headers: any }> = []
    const { sdk } = loadSdk(async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
      return { ok: true, status: 201 }
    })

    sdk.init({
      key: 'bughq_demo_key',
      platform: 'macos',
      release: '1.1.0+42',
      enabled: false,
    })

    // While opted out, automatic errors do not leave the device.
    const skipped = await sdk.captureError(new Error('Should stay local'))
    expect(skipped.skipped).toBe(true)
    expect(calls).toHaveLength(0)

    // Explicit user click ("Share report with BugHQ") sends a scrubbed diagnostic report.
    const forced = await sdk.captureReport({
      title: 'Quick Clean finished with issues',
      category: 'quick-clean',
      summary: '55 cleaned · 1 failed',
      issues: ['/Users/chris/Library/Caches/Dia · ENOENT'],
      force: true,
    })
    expect(forced.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://bughq.org/api/errors')
    expect(calls[0].headers['X-BugHQ-Key']).toBe('bughq_demo_key')
    expect(calls[0].body.report.issues).toEqual(['~/Library/Caches/Dia · ENOENT'])

    // Opting in starts a release health session.
    sdk.setEnabled(true)
    await Promise.resolve()
    expect(calls.some(c => c.url === 'https://bughq.org/api/sessions')).toBe(true)
  })

  test('queues failed deliveries offline and replays them to /api/errors/batch on flush', async () => {
    let online = false
    const calls: Array<{ url: string, body: any }> = []
    const { sdk } = loadSdk(async (url, init) => {
      if (!online)
        throw new Error('offline')
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 202 }
    })

    sdk.init({ key: 'bughq_demo_key', platform: 'macos', release: '1.1.0+42', enabled: true })
    await sdk.captureError(new Error(scrubDesktopText('Failed on /Users/chris/Desktop')))

    online = true
    const flushed = await sdk.flush()
    expect(flushed.ok).toBe(true)
    expect(flushed.flushed).toBe(1)
    expect(calls[0].url).toBe('https://bughq.org/api/errors/batch')
    expect(calls[0].body.events).toHaveLength(1)
    expect(calls[0].body.events[0].message).toBe('Failed on ~/Desktop')
  })
})

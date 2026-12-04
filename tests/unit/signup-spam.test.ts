// Signup spam reached this app: names like "Rekor 70.000 TL bonus!
// https://bit.ly/..." registered against victims' addresses, so the welcome
// email delivered the link. These pin the three layers that stop it.
import { describe, expect, it } from 'bun:test'
import Honeypot from '../../storage/framework/defaults/app/Middleware/Honeypot'
import { nameContainsLink } from '../../app/Support/signup-guard'

const spamNames = [
  '💰Rekor 70.000 TL bonus! Ucretsiz hesabini ac ve parayi aninda katla! https://bit.ly/4gqgm1l 💰',
  'Free bonus at www.example-casino.ru',
  'claim example.ru/bonus',
]
const realNames = ['Ada Lovelace', 'J.R.R. Tolkien', 'Mary-Jane O\'Neil', 'Zoë Saldaña', 'Glenn Michael Torregosa']

async function status(body: Record<string, unknown>, params?: string): Promise<number> {
  try {
    await Honeypot.handle({ all: () => body, get: (k: string) => body[k], _middlewareParams: params ? { honeypot: params } : undefined } as never)
    return 200
  }
  catch (error) {
    return Number((error as { status?: number }).status ?? 500)
  }
}

describe('signup spam', () => {
  it('spots a link in a name and leaves real names alone', () => {
    for (const name of spamNames) expect(nameContainsLink(name)).toBe(true)
    for (const name of realNames) expect(nameContainsLink(name)).toBe(false)
  })

  it('refuses a filled trap and a form sent in under three seconds, even as honeypot:strict', async () => {
    expect(await status({ _hp: 'http://x', _renderedMs: 9000 }, 'strict')).toBe(422)
    expect(await status({ _hp: '', _renderedMs: 500 }, 'strict')).toBe(429)
    expect(await status({ _hp: '', _renderedMs: 9000, name: 'Ada Lovelace' }, 'strict')).toBe(200)
  })

  it('guards POST /register and registers the middleware alias', async () => {
    expect(await Bun.file('routes/auth.ts').text()).toContain("route.post('/register', 'Actions/Auth/RegisterAction').middleware('honeypot:strict')")
    expect(await Bun.file('app/Middleware.ts').text()).toContain("'honeypot': 'Honeypot'")
  })

  it('checks the name before registering, so no welcome email goes out', async () => {
    const action = await Bun.file('app/Actions/Auth/RegisterAction.ts').text()
    expect(action.indexOf('nameContainsLink(name)')).toBeGreaterThan(-1)
    expect(action.indexOf('nameContainsLink(name)')).toBeLessThan(action.indexOf('await register('))
  })

  it('sends the trap and timing fields from the signup page', async () => {
    const page = await Bun.file('resources/views/register.stx').text()
    expect(page).toContain('...honeypot.fields()')
    expect(page).toContain('@input="honeypot.set($event.target.value)"')
  })
})

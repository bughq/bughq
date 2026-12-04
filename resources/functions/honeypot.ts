/**
 * The form half of the `honeypot` middleware on POST /register.
 *
 * Same contract as the framework's `createHoneypot()`
 * (`@stacksjs/defaults/functions/honeypot`), copied here because client
 * scripts can't import framework defaults: `storage/framework/defaults` is
 * a dev-only symlink, and neither CI nor the stx typecheck resolves it.
 *
 * `_hp` is whatever landed in the off-screen trap input (empty for a person),
 * `_renderedMs` how long the form was open before it was sent.
 */
export interface HoneypotFields {
  _hp: string
  _renderedMs: number
}

export function createHoneypot(now: () => number = Date.now): { set: (value: unknown) => void, fields: () => HoneypotFields } {
  const openedAt = now()
  let value = ''
  return {
    set(next) {
      value = typeof next === 'string' ? next : ''
    },
    fields() {
      return { _hp: value, _renderedMs: Math.max(0, now() - openedAt) }
    },
  }
}

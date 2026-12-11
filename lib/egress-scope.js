/**
 * Which async work may use the plugin's egress.
 *
 * The egress dispatcher has to be installed process-wide (undici dispatchers
 * are global), but it must not capture traffic that belongs to someone else:
 * a stalled WARP tunnel once routed DSH's own model gateway and made every
 * request fail with "Connection error.". Loopback bypass fixed the gateway,
 * but any other plugin in the same process would still be tunneled.
 *
 * AsyncLocalStorage carries the marker across awaits, timers and promises, so
 * the dispatcher can route only the work this plugin started and delegate
 * everything else to the dispatcher it replaced.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const storage = new AsyncLocalStorage()

/**
 * Run `fn` inside the plugin's egress scope. Every fetch it reaches — directly
 * or through an engine — inherits the scope.
 */
export function runInEgressScope(fn) {
  return storage.run(true, fn)
}

/** True when the current async context belongs to this plugin. */
export function inEgressScope() {
  return storage.getStore() === true
}

/** Wrap a tool/provider entry point so its network work carries the scope. */
export function scoped(fn) {
  return function (...args) {
    return storage.run(true, function () {
      return fn.apply(this, args)
    })
  }
}

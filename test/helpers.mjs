/**
 * Fixtures shared by the Mulqi Websearch test files.
 *
 * fakeContext()  — a fake cordis context that records what `apply()` registers.
 * loadPlugin()   — a fresh import of lib/index.js (query cache-buster).
 * startServer()  — a 127.0.0.1 HTTP fixture on an ephemeral port.
 * closeServer()  — closes a fixture server, draining in-flight connections.
 *
 * This module declares no tests. `npm test` names the test files explicitly so
 * this helper is never loaded as a zero-test "passing" file.
 */
import http from 'node:http'

const PLUGIN_URL = new URL('../lib/index.js', import.meta.url)

export function fakeContext() {
  const registered = { search: [], fetch: [], tools: [], effects: [], cleansups: [] }
  const ctx = {
    web: {
      registerSearchProvider(provider) {
        registered.search.push(provider)
        return () => {}
      },
      registerFetchProvider(provider) {
        registered.fetch.push(provider)
        return () => {}
      },
    },
    effect(fn) {
      registered.effects.push(fn)
      const cleanup = fn()
      if (typeof cleanup === 'function') registered.cleansups.push(cleanup)
      return cleanup
    },
    inject(_names, fn) {
      fn(Object.assign({}, ctx, {
        tools: {
          register(definition) {
            registered.tools.push(definition)
            return () => {}
          },
        },
      }))
    },
  }
  return { ctx, registered }
}

export function loadPlugin() {
  return import(PLUGIN_URL.href + '?t=' + Math.random())
}

export function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

export function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    server.close(resolve)
  })
}

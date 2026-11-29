// ponytail: DSH peers stay optional when this fork is imported as a plain
// engine library. A real DSH profile supplies the real implementations; the
// fallbacks are inert for the engine-only imports this plugin performs.
let tools = {}
let settings = {}
let schema
try { tools = await import('@deepseek-ai/dsh-tools') } catch { /* host not mounted */ }
try { settings = await import('@deepseek-ai/dsh-settings') } catch { /* host not mounted */ }
try { schema = (await import('@deepseek-ai/schemastery')).default } catch { /* host not mounted */ }

const makeChain = () => new Proxy(function () {}, {
  get: () => () => makeChain(),
  apply: () => makeChain(),
})
const chain = makeChain()
const z = schema ?? new Proxy(function () {}, { get: () => chain, apply: () => chain })

export const defineTool = tools.defineTool ?? ((definition) => definition)
export const SettingsConflictError = settings.SettingsConflictError ?? class SettingsConflictError extends Error {}
export { z }
export default z

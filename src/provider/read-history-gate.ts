import { PROVIDER_ID } from '../common/types.ts'
import { pruneAgyReadHistory } from './read-history-prune.ts'

interface Owner { session: { id: string; requestHeader?(): { config?: Route } | undefined }; ctx?: { get(name: string): unknown } }
interface Route { provider: string; model: string }
interface Step { agent: Owner; signal: AbortSignal; modelSelection: Route }
interface Assembly extends Partial<Step> {
  scope?: object
  session?: object
  toolStep?: { agent: object; declares(definition: object): boolean }
}
interface Options {
  mirror: object
  reader: object
  /** The actual attached, published bridge, or undefined when recovery isn't available. */
  bridge(owner: Owner, model: string): object | undefined
  toolsStillVisible(owner: Owner): boolean
  warn(): void
}

// pre-step precedes request/header: the previous header is not proof of this step's tool set.
// The step captured by the host immediately before pre-step pins exact tool identities.
export function createReadHistoryGate(options: Options, prune = pruneAgyReadHistory) {
  const declared = new WeakMap<Owner, { signal: AbortSignal; route: Route }>()
  const warned = new WeakSet<Owner>()
  return {
    observe(c: Assembly) {
      if (!c.agent) return
      declared.delete(c.agent)
      if (c.scope === c.agent && c.session === c.agent.session && c.signal && !c.signal.aborted &&
          c.modelSelection?.provider === PROVIDER_ID && c.toolStep?.agent === c.agent && typeof c.toolStep.declares === 'function' &&
          c.toolStep.declares(options.mirror) && c.toolStep.declares(options.reader)) {
        declared.set(c.agent, { signal: c.signal, route: c.modelSelection })
      }
    },
    async before({ agent, signal, modelSelection }: Step) {
      const proof = declared.get(agent)
      declared.delete(agent)
      if (!proof || signal.aborted || proof.signal !== signal || proof.route !== modelSelection) return
      try {
        const previous = agent.session.requestHeader?.()?.config
        if (previous?.provider !== PROVIDER_ID || previous.model !== modelSelection.model) return
        const bridge = options.bridge(agent, modelSelection.model)
        const meter = agent.ctx?.get('tokenMeter') as { estimateMessage(msg: unknown): number } | undefined
        const ready = () => !signal.aborted && !!bridge && bridge === options.bridge(agent, modelSelection.model) && options.toolsStillVisible(agent)
        if (typeof meter?.estimateMessage === 'function' && ready()) await prune(agent.session, meter, signal, ready)
      } catch {
        // Optimisation is optional: never reject a user turn because history could not be verified.
        if (!signal.aborted && !warned.has(agent)) { warned.add(agent); options.warn() }
      }
    },
  }
}

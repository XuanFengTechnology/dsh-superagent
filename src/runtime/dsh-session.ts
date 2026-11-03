/** Adapt a DSH session to the portable Source tool contract without changing its agent loop. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { RuntimeSession } from './ports.ts'
export function dshRuntimeSession(agent: Agent): RuntimeSession {
  return { id: agent.id, runtime: 'dsh', image: async ({ data, mediaType, name }) => {
    const attachments = agent.ctx.get('attachments'), llm = agent.ctx.get('llm')
    const route = agent.session.requestHeader()?.config ?? agent.options
    const info = route.provider && route.model && llm ? await llm.resolveModelInfo(route.provider, route.model) : undefined
    if (!attachments || !info?.inputModalities?.includes('image')) throw new Error('Current DSH model cannot receive images')
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mediaType) || data.length > Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)) throw new Error('Unsupported image type or attachment exceeds model limits')
    return { native: await attachments.saveImage({ data: Buffer.from(data), mediaType: mediaType as ImageMediaType, ...(name ? { name } : {}) }) }
  } }
}

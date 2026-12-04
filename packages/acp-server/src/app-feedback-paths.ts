export const APP_FEEDBACK_ROOT = '/v1/mobile/app-feedback/'

export const APP_FEEDBACK_ROUTES = {
  target: { method: 'GET', template: `${APP_FEEDBACK_ROOT}:project/target` },
  upload: { method: 'POST', template: `${APP_FEEDBACK_ROOT}:project/image-uploads` },
  thought: { method: 'POST', template: `${APP_FEEDBACK_ROOT}:project/thoughts` },
} as const

export function appFeedbackProject(method: string, pathname: string): string | undefined {
  if (!pathname.startsWith(APP_FEEDBACK_ROOT)) return undefined
  const match = /^([a-z0-9][a-z0-9-]*)\/(target|image-uploads|thoughts)$/.exec(
    pathname.slice(APP_FEEDBACK_ROOT.length)
  )
  if (!match || method !== (match[2] === 'target' ? 'GET' : 'POST')) return undefined
  return match[1]
}

export const APP_DESIGN_ROOT = '/v1/mobile/app-design/'
export const DESIGN_OPEN = `${APP_DESIGN_ROOT}:project/open`
export const DESIGN_COMMENTS = `${APP_DESIGN_ROOT}:project/comments`

export function designProject(method: string, pathname: string) {
  const match = /^([a-z0-9][a-z0-9-]*)\/(open|comments|comments\/[^/]+)$/.exec(
    pathname.slice(APP_DESIGN_ROOT.length)
  )
  if (!match) return undefined
  const route = match[2]
  if (route === 'open') return method === 'POST' ? match[1] : undefined
  if (route === 'comments') return method === 'POST' || method === 'GET' ? match[1] : undefined
  return method === 'PATCH' ? match[1] : undefined
}

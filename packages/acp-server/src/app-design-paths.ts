export const APP_DESIGN_ROOT = '/v1/mobile/app-design/'
export const DESIGN_COMMENTS = `${APP_DESIGN_ROOT}:project/comments`

export function designProject(method: string, pathname: string) {
  const match = /^([a-z0-9][a-z0-9-]*)\/comments(\/[^/]+)?$/.exec(
    pathname.slice(APP_DESIGN_ROOT.length)
  )
  if (!match || !(match[2] ? method === 'PATCH' : method === 'GET' || method === 'POST'))
    return undefined
  return match[1]
}

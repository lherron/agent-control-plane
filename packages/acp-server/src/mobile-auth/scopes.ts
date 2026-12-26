import { mobileApiIdForScope } from '../mobile-apis.js'

export const FOUNDRY_UI_SCOPE = 'api:foundry-ui'

export const VOX_SCOPE = 'api:vox'

const nativeFeedbackProjects = new Map<string, string>([
  [FOUNDRY_UI_SCOPE, 'foundry-ui'],
  [VOX_SCOPE, 'voxelworld'],
])

export function nativeMobileFeedbackProject(scope: string): string | undefined {
  return nativeFeedbackProjects.get(scope)
}

export function isRegisteredMobileScope(scope: unknown): scope is string {
  return (
    typeof scope === 'string' &&
    (nativeMobileFeedbackProject(scope) !== undefined || mobileApiIdForScope(scope) !== undefined)
  )
}

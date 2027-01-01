import { resolveControlSocketPath } from 'hrc-core'
import type { AcpHrcClient } from './deps.js'
import { AcpHrcSdkClient } from './hrc-client.js'
import { isEnabledEnvFlag } from './server-config.js'
import { ACP_SERVER_USER_AGENT } from './user-agent.js'

/** ACP's connection to HRC, or undefined where `ACP_HRC_DISABLED` turns it off (the dev environment). */
export function connectHrc(env: NodeJS.ProcessEnv = process.env): AcpHrcClient | undefined {
  if (isEnabledEnvFlag(env['ACP_HRC_DISABLED'])) return undefined
  return new AcpHrcSdkClient({
    socketPath: resolveControlSocketPath(),
    userAgent: ACP_SERVER_USER_AGENT,
    caller: 'acp-server',
  }) as unknown as AcpHrcClient
}

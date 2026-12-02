import { describe, expect, test } from 'bun:test'
import { createHttpClient } from '../src/index.js'

describe('AcpClient public surface', () => {
  test('pins the exported client method set', () => {
    expect(Object.keys(createHttpClient()).sort()).toEqual([
      'addMembership',
      'appendSystemEvent',
      'createAgent',
      'createAgentPulpitMessage',
      'createProject',
      'getAgent',
      'getProject',
      'listAgents',
      'listInterfaceBindings',
      'listMemberships',
      'listProjects',
      'listSystemEvents',
      'patchAgent',
      'patchAgentProfile',
      'setProjectDefaultAgent',
      'upsertInterfaceBinding',
    ])
  })
})

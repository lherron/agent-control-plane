import {
  handleMobileThreadCreate,
  handleMobileThreadList,
  handleMobileThreadOptions,
} from '../c2/mobile-thread-routes.js'
import { handleC2Action, handleC2Snapshot, handleC2V1Gone } from '../c2/routes.js'
import { handleThreadCreate, handleThreadOptions } from '../c2/thread-routes.js'
import { handleCreateAdminAgent, handleListAdminAgents } from '../handlers/admin-agents.js'
import { handleReconcileAdminContributions } from '../handlers/admin-contributions-reconcile.js'
import {
  handleListInterfaceIdentities,
  handleRegisterInterfaceIdentity,
} from '../handlers/admin-interface-identities.js'
import {
  handleCreateAdminJob,
  handleListAdminJobs,
  handleValidateAdminJob,
} from '../handlers/admin-jobs.js'
import { handleCreateMembership, handleListMemberships } from '../handlers/admin-memberships.js'
import { handleCreateAdminProject, handleListAdminProjects } from '../handlers/admin-projects.js'
import { handleAppendSystemEvent, handleListSystemEvents } from '../handlers/admin-system-events.js'
import { handleCatalogAgentInspection } from '../handlers/agent-inspection.js'
import { handleCreateAgentPulpitMessage } from '../handlers/agent-pulpit-messages.js'
import { handleListConversationThreads } from '../handlers/conversation-threads.js'
import { handleCreateCoordinationMessage } from '../handlers/coordination-messages.js'
import { handleListFailedDeliveries } from '../handlers/delivery-list-failed.js'
import { handleGetDeploymentCoherence } from '../handlers/deployment-coherence.js'
import { handleHealth } from '../handlers/health.js'
import { handleCreateInput } from '../handlers/inputs.js'
import { handleCreateInterfaceBinding } from '../handlers/interface-bindings-create.js'
import { handleListInterfaceBindings } from '../handlers/interface-bindings-list.js'
import { handleCreateInterfaceMessage } from '../handlers/interface-messages.js'
import {
  handleApplyManagedResources,
  handleGetManagedResourcesStatus,
  handleReconcileManagedResources,
} from '../handlers/managed-resources.js'
import { handleCreateMessage } from '../handlers/messages.js'
import {
  handleListMobileAuthDevices,
  handleMintMobilePairingCode,
  handleRevokeMobileAuthDevice,
  handleSetMobileAuthEnforce,
} from '../handlers/mobile-auth-admin.js'
import { handleMobileDashboard } from '../handlers/mobile-dashboard.js'
import { handleJobhuntTriage } from '../handlers/mobile-jobhunt.js'
import {
  handleMobileDmTargets,
  handleMobileMessagesQuery,
  handleMobileMessagesWatch,
  handleMobileSemanticDm,
} from '../handlers/mobile-messages.js'
import { handleMobilePluginCatalog } from '../handlers/mobile-plugins.js'
import { handleMobileProjects } from '../handlers/mobile-projects.js'
import { handleMobileSessionGenerations } from '../handlers/mobile-session-generations.js'
import { handleCreateMobileSession } from '../handlers/mobile-sessions-create.js'
import { handleMobileHistory } from '../handlers/mobile-timeline.js'
import {
  handleMobileHealth,
  handleMobilePair,
  handleMobilePairing,
  handleMobileSessionsPage,
} from '../handlers/mobile.js'
import { handleOpsDashboardEvents } from '../handlers/ops-dashboard-events.js'
import { handleOpsDashboardSnapshot } from '../handlers/ops-dashboard-snapshot.js'
import {
  handlePluginEventsTail,
  handlePluginEventsUpgradeRequired,
  handleResolvePluginEventCursor,
} from '../handlers/plugin-events.js'
import { handleResolveRuntime } from '../handlers/runtime-resolve.js'
import { handleSessionRefEvents } from '../handlers/session-refs-events.js'
import { handleListSessions } from '../handlers/sessions-list.js'
import { handleResetSession } from '../handlers/sessions-reset.js'
import { handleResolveSession } from '../handlers/sessions-resolve.js'
import { handleAcpEventWebhook } from '../handlers/webhooks-events.js'
import { handleWrkqWebhook } from '../handlers/webhooks-wrkq.js'
import { handleCreateWorkflowInteractRun } from '../handlers/workflow-interact-runs.js'
import { handleCreateWorkflowParticipantRun } from '../handlers/workflow-participant-runs.js'
import { handleLaunchWrkfAction } from '../handlers/wrkf-action-launch.js'
import { handleWrkfDeliverEffects } from '../handlers/wrkf-deliver-effects.js'
import { handleWrkfPing } from '../handlers/wrkf-ping.js'
import { handleListWrkqTasks } from '../handlers/wrkq-tasks.js'
import { handleLaunchSession } from '../launch-role-scoped.js'
import { withActorAndAuthz } from '../middleware/actor-and-authz.js'

import type { ResolvedAcpServerDeps } from '../deps.js'
import { mutatingRouteSpecs } from './mutating-routes.js'
import type { RouteHandler } from './route-context.js'

export type ExactRouteHandlers = Record<string, RouteHandler>

export function exactRouteKey(method: string, pathname: string): string {
  return `${method} ${pathname}`
}

function maybeWrapMutatingRoute(
  method: string,
  pathname: string,
  handler: RouteHandler
): RouteHandler {
  const spec = mutatingRouteSpecs[exactRouteKey(method, pathname)]
  return spec === undefined ? handler : withActorAndAuthz(spec, handler)
}

export function buildExactRouteHandlers(_deps: ResolvedAcpServerDeps): ExactRouteHandlers {
  return {
    [exactRouteKey('GET', '/v1/mobile/jobhunt/triage')]: handleJobhuntTriage,
    [exactRouteKey('GET', '/v1/mobile/plugins')]: handleMobilePluginCatalog,
    [exactRouteKey('GET', '/admin/agents')]: handleCatalogAgentInspection,
    [exactRouteKey('POST', '/v1/interface/bindings')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/interface/bindings',
      handleCreateInterfaceBinding
    ),
    [exactRouteKey('GET', '/v1/interface/bindings')]: handleListInterfaceBindings,
    [exactRouteKey('POST', '/v1/interface/messages')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/interface/messages',
      handleCreateInterfaceMessage
    ),
    [exactRouteKey('POST', '/v1/agent-pulpit/messages')]: handleCreateAgentPulpitMessage,
    [exactRouteKey('POST', '/v1/workflow-interact-runs')]: handleCreateWorkflowInteractRun,
    [exactRouteKey('POST', '/v1/workflow-participant-runs')]: handleCreateWorkflowParticipantRun,
    [exactRouteKey('POST', '/v1/inputs')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/inputs',
      handleCreateInput
    ),
    [exactRouteKey('POST', '/v1/messages')]: handleCreateMessage,
    [exactRouteKey('POST', '/v1/admin/agents')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/agents',
      handleCreateAdminAgent
    ),
    [exactRouteKey('GET', '/v1/admin/agents')]: handleListAdminAgents,
    [exactRouteKey('POST', '/v1/admin/projects')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/projects',
      handleCreateAdminProject
    ),
    [exactRouteKey('GET', '/v1/admin/projects')]: handleListAdminProjects,
    [exactRouteKey('POST', '/v1/admin/memberships')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/memberships',
      handleCreateMembership
    ),
    [exactRouteKey('GET', '/v1/admin/memberships')]: handleListMemberships,
    [exactRouteKey('POST', '/v1/admin/interface-identities')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/interface-identities',
      handleRegisterInterfaceIdentity
    ),
    [exactRouteKey('GET', '/v1/admin/interface-identities')]: handleListInterfaceIdentities,
    [exactRouteKey('POST', '/v1/admin/system-events')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/system-events',
      handleAppendSystemEvent
    ),
    [exactRouteKey('GET', '/v1/admin/system-events')]: handleListSystemEvents,
    [exactRouteKey('POST', '/v1/admin/jobs')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/jobs',
      handleCreateAdminJob
    ),
    [exactRouteKey('POST', '/v1/admin/jobs/validate')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/jobs/validate',
      handleValidateAdminJob
    ),
    [exactRouteKey('POST', '/v1/admin/contributions/reconcile')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/contributions/reconcile',
      handleReconcileAdminContributions
    ),
    [exactRouteKey('POST', '/v1/admin/managed-resources/apply')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/managed-resources/apply',
      handleApplyManagedResources
    ),
    [exactRouteKey('POST', '/v1/admin/managed-resources/status')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/managed-resources/status',
      handleGetManagedResourcesStatus
    ),
    [exactRouteKey('POST', '/v1/admin/managed-resources/reconcile')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/managed-resources/reconcile',
      handleReconcileManagedResources
    ),
    [exactRouteKey('GET', '/v1/admin/jobs')]: handleListAdminJobs,
    [exactRouteKey('GET', '/v1/admin/deployment-coherence')]: handleGetDeploymentCoherence,
    [exactRouteKey('GET', '/v1/conversation/threads')]: handleListConversationThreads,
    [exactRouteKey('POST', '/v1/coordination/messages')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/coordination/messages',
      handleCreateCoordinationMessage
    ),
    [exactRouteKey('GET', '/v1/gateway/deliveries')]: handleListFailedDeliveries,
    [exactRouteKey('GET', '/v1/ops/session-dashboard/snapshot')]: handleOpsDashboardSnapshot,
    [exactRouteKey('GET', '/v1/ops/session-dashboard/events')]: handleOpsDashboardEvents,
    [exactRouteKey('GET', '/v1/plugins/events/tail')]: handlePluginEventsTail,
    [exactRouteKey('POST', '/v1/plugins/events/resolve-cursor')]: handleResolvePluginEventCursor,
    [exactRouteKey('GET', '/v1/plugins/events')]: handlePluginEventsUpgradeRequired,
    [exactRouteKey('POST', '/v1/runtime/resolve')]: handleResolveRuntime,
    [exactRouteKey('POST', '/v1/sessions/launch')]: handleLaunchSession,
    [exactRouteKey('POST', '/v1/sessions/resolve')]: handleResolveSession,
    [exactRouteKey('GET', '/v1/session-refs/events')]: handleSessionRefEvents,
    [exactRouteKey('GET', '/v1/sessions')]: handleListSessions,
    [exactRouteKey('POST', '/v1/sessions/reset')]: handleResetSession,
    [exactRouteKey('GET', '/health')]: handleHealth,
    [exactRouteKey('GET', '/v1/mobile/health')]: handleMobileHealth,
    [exactRouteKey('GET', '/v1/c2/threads/options')]: handleThreadOptions,
    [exactRouteKey('POST', '/v1/c2/threads')]: handleThreadCreate,
    [exactRouteKey('GET', '/v1/mobile/c2/threads')]: handleMobileThreadList,
    [exactRouteKey('GET', '/v1/mobile/c2/threads/options')]: handleMobileThreadOptions,
    [exactRouteKey('POST', '/v1/mobile/c2/threads')]: handleMobileThreadCreate,
    [exactRouteKey('GET', '/v1/mobile/c2/cards')]: handleC2V1Gone,
    [exactRouteKey('POST', '/v1/mobile/c2/actions')]: handleC2V1Gone,
    [exactRouteKey('GET', '/v1/mobile/c2/v2/snapshot')]: handleC2Snapshot,
    [exactRouteKey('POST', '/v1/mobile/c2/v2/actions')]: handleC2Action,
    [exactRouteKey('GET', '/v1/mobile/pairing')]: handleMobilePairing,
    [exactRouteKey('POST', '/v1/mobile/pair')]: handleMobilePair,
    [exactRouteKey('POST', '/v1/mobile/sessions')]: handleCreateMobileSession,
    [exactRouteKey('GET', '/v2/mobile/sessions')]: handleMobileSessionsPage,
    [exactRouteKey('GET', '/v1/mobile/dashboard')]: handleMobileDashboard,
    [exactRouteKey('GET', '/v2/mobile/dashboard')]: handleMobileDashboard,
    [exactRouteKey('GET', '/v1/mobile/history')]: handleMobileHistory,
    [exactRouteKey('GET', '/v1/mobile/session-generations')]: handleMobileSessionGenerations,
    [exactRouteKey('GET', '/v1/mobile/projects')]: handleMobileProjects,
    [exactRouteKey('GET', '/v1/mobile/dm/targets')]: handleMobileDmTargets,
    [exactRouteKey('POST', '/v1/mobile/messages/query')]: handleMobileMessagesQuery,
    [exactRouteKey('POST', '/v1/mobile/messages/dm')]: handleMobileSemanticDm,
    [exactRouteKey('GET', '/v1/mobile/messages/watch')]: handleMobileMessagesWatch,
    // Loopback-only operator surface for bearer auth (spec §4): the server is the
    // state file's only writer, so `acp mobile ...` mutates it through these.
    [exactRouteKey('POST', '/v1/mobile/auth/pairing-code')]: handleMintMobilePairingCode,
    [exactRouteKey('GET', '/v1/mobile/auth/devices')]: handleListMobileAuthDevices,
    [exactRouteKey('POST', '/v1/mobile/auth/devices/revoke')]: handleRevokeMobileAuthDevice,
    [exactRouteKey('POST', '/v1/mobile/auth/enforce')]: handleSetMobileAuthEnforce,
    [exactRouteKey('GET', '/v1/wrkf/ping')]: handleWrkfPing,
    [exactRouteKey('GET', '/v1/wrkq/tasks')]: handleListWrkqTasks,
    [exactRouteKey('POST', '/v1/wrkf/effects/deliver')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/wrkf/effects/deliver',
      handleWrkfDeliverEffects
    ),
    [exactRouteKey('POST', '/v1/wrkf/actions/launch')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/wrkf/actions/launch',
      handleLaunchWrkfAction
    ),
    // Loopback-trusted webhook ingest (no actor/authz wrapper).
    [exactRouteKey('POST', '/v1/webhooks/events')]: handleAcpEventWebhook,
    [exactRouteKey('POST', '/v1/webhooks/wrkq')]: handleWrkqWebhook,
  }
}

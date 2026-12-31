import {
  handleMobileThreadCreate,
  handleMobileThreadList,
  handleMobileThreadOptions,
} from '../c2/mobile-thread-routes.js'
import { handleC2RefreshTrace } from '../c2/refresh-trace.js'
import {
  handleC2Action,
  handleC2Snapshot,
  handleC2V1Gone,
  handleMemberCards,
} from '../c2/routes.js'
import { handleRoutePick, handleRouteSend } from '../c2/semantic-router.js'
import { handleThreadCreate, handleThreadOptions } from '../c2/thread-routes.js'
import { handleDesktopThreads } from '../c2/thread-workspace-routes.js'
import { handleMeasurementsActivity, handleMeasurementsIndex } from '../fitkit/measurements-wire.js'
import {
  handleMeasurementsDispatch,
  handleMeasurementsWaive,
} from '../fitkit/measurements-writes.js'
import { handleCreateAdminAgent, handleListAdminAgents } from '../handlers/admin-agents.js'
import { handleReconcileAdminContributions } from '../handlers/admin-contributions-reconcile.js'
import { handleCreateMembership, handleListMemberships } from '../handlers/admin-memberships.js'
import { handleCreateAdminProject, handleListAdminProjects } from '../handlers/admin-projects.js'
import { handleAppendSystemEvent, handleListSystemEvents } from '../handlers/admin-system-events.js'
import { handleCatalogAgentInspection } from '../handlers/agent-inspection.js'
import { handleCreateAgentPulpitMessage } from '../handlers/agent-pulpit-messages.js'
import { handleCreateCoordinationMessage } from '../handlers/coordination-messages.js'
import { handleListFailedDeliveries } from '../handlers/delivery-list-failed.js'
import { handleGetDeploymentCoherence } from '../handlers/deployment-coherence.js'
import {
  handleFitkitDefinitions,
  handleFitkitMeasurements,
  handleFitkitOverview,
  handleFitkitPlays,
  handleFitkitProjects,
  handleFitkitStandups,
  handleFoundryGrid,
} from '../handlers/fitkit.js'
import { handleHealth } from '../handlers/health.js'
import { handleCreateInput } from '../handlers/inputs.js'
import { handleCreateInterfaceBinding } from '../handlers/interface-bindings-create.js'
import { handleListInterfaceBindings } from '../handlers/interface-bindings-list.js'
import { handleCreateInterfaceMessage } from '../handlers/interface-messages.js'
import {
  handleListMobileAuthDevices,
  handleMintMobilePairingCode,
  handleRevokeMobileAuthDevice,
  handleSetMobileAuthEnforce,
} from '../handlers/mobile-auth-admin.js'
import { handleMobileDashboard } from '../handlers/mobile-dashboard.js'
import { handleMobileFoundryJobs } from '../handlers/mobile-foundry-jobs.js'
import { handleMobileFoundryObservations } from '../handlers/mobile-foundry-observations.js'
import {
  handleJobhuntResumes,
  handleJobhuntSummary,
  handleJobhuntTriage,
  handleJobhuntWordings,
} from '../handlers/mobile-jobhunt.js'
import { handleMobileLoad } from '../handlers/mobile-load.js'
import {
  handleMobileDmTargets,
  handleMobileMessagesQuery,
  handleMobileMessagesWatch,
  handleMobileSemanticDm,
} from '../handlers/mobile-messages.js'
import { handleMobilePluginCatalog, handleMobilePluginStatus } from '../handlers/mobile-plugins.js'
import { handleMobileProjects } from '../handlers/mobile-projects.js'
import { handleMobileQuota } from '../handlers/mobile-quota.js'
import { handleMobileSessionGenerations } from '../handlers/mobile-session-generations.js'
import { handleCreateMobileSession } from '../handlers/mobile-sessions-create.js'
import { handleMobileHistory } from '../handlers/mobile-timeline.js'
import {
  handleCreateMobileWidget,
  handleListMobileWidgets,
  handleMobileWidgetEvents,
  handleMobileWidgetStreamUpgradeRequired,
} from '../handlers/mobile-widgets.js'
import {
  handleMobileHealth,
  handleMobilePair,
  handleMobilePairing,
  handleMobileSessionsPage,
} from '../handlers/mobile.js'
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
import { handleWrkqWebhook } from '../handlers/webhooks-wrkq.js'
import { handleCreateWorkflowParticipantRun } from '../handlers/workflow-participant-runs.js'
import { handleLaunchWrkfAction } from '../handlers/wrkf-action-launch.js'
import { handleWrkfPing } from '../handlers/wrkf-ping.js'
import { handleListWrkqTasks } from '../handlers/wrkq-tasks.js'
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
    [exactRouteKey('GET', '/v1/mobile/jobhunt/summary')]: handleJobhuntSummary,
    [exactRouteKey('GET', '/v1/mobile/jobhunt/wordings')]: handleJobhuntWordings,
    [exactRouteKey('GET', '/v1/mobile/jobhunt/resumes')]: handleJobhuntResumes,
    [exactRouteKey('GET', '/v1/mobile/plugins')]: handleMobilePluginCatalog,
    [exactRouteKey('GET', '/v1/mobile/plugins/status')]: handleMobilePluginStatus,
    [exactRouteKey('GET', '/v1/mobile/widgets')]: handleListMobileWidgets,
    [exactRouteKey('POST', '/v1/mobile/widgets')]: handleCreateMobileWidget,
    [exactRouteKey('GET', '/v1/mobile/widgets/events')]: handleMobileWidgetEvents,
    [exactRouteKey('GET', '/v1/mobile/widgets/stream')]: handleMobileWidgetStreamUpgradeRequired,
    [exactRouteKey('GET', '/v2/mobile/fitkit/measurements')]: handleMeasurementsIndex,
    [exactRouteKey('GET', '/v2/mobile/fitkit/measurements/activity')]: handleMeasurementsActivity,
    [exactRouteKey('POST', '/v2/mobile/fitkit/measurements/dispatch')]: handleMeasurementsDispatch,
    [exactRouteKey('POST', '/v2/mobile/fitkit/measurements/waive')]: handleMeasurementsWaive,
    [exactRouteKey('GET', '/v1/mobile/fitkit/grid')]: handleFoundryGrid,
    [exactRouteKey('GET', '/v1/fitkit/overview')]: handleFitkitOverview,
    [exactRouteKey('GET', '/v1/fitkit/standups')]: handleFitkitStandups,
    [exactRouteKey('GET', '/v1/fitkit/measurements')]: handleFitkitMeasurements,
    [exactRouteKey('GET', '/v1/fitkit/definitions')]: handleFitkitDefinitions,
    [exactRouteKey('GET', '/v1/fitkit/plays')]: handleFitkitPlays,
    [exactRouteKey('GET', '/v1/fitkit/projects')]: handleFitkitProjects,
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
    [exactRouteKey('POST', '/v1/workflow-participant-runs')]: handleCreateWorkflowParticipantRun,
    [exactRouteKey('POST', '/v1/inputs')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/inputs',
      handleCreateInput
    ),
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
    [exactRouteKey('POST', '/v1/admin/system-events')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/system-events',
      handleAppendSystemEvent
    ),
    [exactRouteKey('GET', '/v1/admin/system-events')]: handleListSystemEvents,
    [exactRouteKey('POST', '/v1/admin/contributions/reconcile')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/admin/contributions/reconcile',
      handleReconcileAdminContributions
    ),
    [exactRouteKey('GET', '/v1/admin/deployment-coherence')]: handleGetDeploymentCoherence,
    [exactRouteKey('POST', '/v1/coordination/messages')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/coordination/messages',
      handleCreateCoordinationMessage
    ),
    [exactRouteKey('GET', '/v1/gateway/deliveries')]: handleListFailedDeliveries,
    [exactRouteKey('GET', '/v1/plugins/events/tail')]: handlePluginEventsTail,
    [exactRouteKey('POST', '/v1/plugins/events/resolve-cursor')]: handleResolvePluginEventCursor,
    [exactRouteKey('GET', '/v1/plugins/events')]: handlePluginEventsUpgradeRequired,
    [exactRouteKey('POST', '/v1/runtime/resolve')]: handleResolveRuntime,
    [exactRouteKey('POST', '/v1/sessions/resolve')]: handleResolveSession,
    [exactRouteKey('GET', '/v1/session-refs/events')]: handleSessionRefEvents,
    [exactRouteKey('GET', '/v1/sessions')]: handleListSessions,
    [exactRouteKey('POST', '/v1/sessions/reset')]: handleResetSession,
    [exactRouteKey('GET', '/health')]: handleHealth,
    [exactRouteKey('GET', '/v1/mobile/health')]: handleMobileHealth,
    [exactRouteKey('GET', '/v1/c2/threads/options')]: handleThreadOptions,
    [exactRouteKey('GET', '/v1/c2/threads')]: handleDesktopThreads,
    [exactRouteKey('GET', '/v1/c2/cards/members')]: handleMemberCards,
    [exactRouteKey('POST', '/v1/c2/route/pick')]: handleRoutePick,
    [exactRouteKey('POST', '/v1/c2/route/send')]: handleRouteSend,
    [exactRouteKey('POST', '/v1/mobile/c2/route/pick')]: handleRoutePick,
    [exactRouteKey('POST', '/v1/mobile/c2/route/send')]: handleRouteSend,
    [exactRouteKey('POST', '/v1/c2/threads')]: handleThreadCreate,
    [exactRouteKey('GET', '/v1/mobile/c2/threads')]: handleMobileThreadList,
    [exactRouteKey('GET', '/v1/mobile/c2/threads/options')]: handleMobileThreadOptions,
    [exactRouteKey('POST', '/v1/mobile/c2/threads')]: handleMobileThreadCreate,
    [exactRouteKey('GET', '/v1/mobile/c2/cards')]: handleC2V1Gone,
    [exactRouteKey('POST', '/v1/mobile/c2/actions')]: handleC2V1Gone,
    [exactRouteKey('GET', '/v1/mobile/c2/v2/snapshot')]: handleC2Snapshot,
    [exactRouteKey('POST', '/v1/mobile/c2/v2/refresh-trace')]: handleC2RefreshTrace,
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
    [exactRouteKey('GET', '/v1/mobile/quota')]: handleMobileQuota,
    [exactRouteKey('GET', '/v1/mobile/load')]: handleMobileLoad,
    [exactRouteKey('GET', '/v1/mobile/foundry/jobs')]: handleMobileFoundryJobs,
    [exactRouteKey('GET', '/v1/mobile/foundry/observations')]: handleMobileFoundryObservations,
    [exactRouteKey('GET', '/v1/mobile/dm/targets')]: handleMobileDmTargets,
    [exactRouteKey('POST', '/v1/mobile/messages/query')]: handleMobileMessagesQuery,
    [exactRouteKey('POST', '/v1/mobile/messages/dm')]: handleMobileSemanticDm,
    [exactRouteKey('GET', '/v1/mobile/messages/watch')]: handleMobileMessagesWatch,
    // Loopback-only operator surface for bearer auth: the server is the
    // state file's only writer, so `acp mobile ...` mutates it through these.
    [exactRouteKey('POST', '/v1/mobile/auth/pairing-code')]: handleMintMobilePairingCode,
    [exactRouteKey('GET', '/v1/mobile/auth/devices')]: handleListMobileAuthDevices,
    [exactRouteKey('POST', '/v1/mobile/auth/devices/revoke')]: handleRevokeMobileAuthDevice,
    [exactRouteKey('POST', '/v1/mobile/auth/enforce')]: handleSetMobileAuthEnforce,
    [exactRouteKey('GET', '/v1/wrkf/ping')]: handleWrkfPing,
    [exactRouteKey('GET', '/v1/wrkq/tasks')]: handleListWrkqTasks,
    [exactRouteKey('POST', '/v1/wrkf/actions/launch')]: maybeWrapMutatingRoute(
      'POST',
      '/v1/wrkf/actions/launch',
      handleLaunchWrkfAction
    ),
    // Loopback-trusted webhook ingest (no actor/authz wrapper).
    [exactRouteKey('POST', '/v1/webhooks/wrkq')]: handleWrkqWebhook,
  }
}

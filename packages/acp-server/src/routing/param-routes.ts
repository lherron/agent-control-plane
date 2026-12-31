import { DESIGN_COMMENTS, DESIGN_OPEN } from '../app-design-paths.js'
import { APP_FEEDBACK_ROUTES, appFeedbackProject } from '../app-feedback-paths.js'
import { handleDesignComments } from '../c2/design-comments.js'
import { handleDesignOpen } from '../c2/design-target.js'
import {
  handleMobileThreadOpen,
  handleMobileThreadRead,
  handleMobileThreadVestaOpen,
} from '../c2/mobile-thread-routes.js'
import {
  handleC2Artifact,
  handleC2Reconcile,
  handleC2V1Gone,
  handleScopedC2Action,
} from '../c2/routes.js'
import {
  handleThreadAsk,
  handleThreadExchanges,
  handleThreadLink,
  handleThreadProposalAccept,
  handleThreadProposalDecline,
} from '../c2/thread-exchange-routes.js'
import {
  handleThreadClose,
  handleThreadEdit,
  handleThreadOpen,
  handleThreadRead,
  handleThreadRebind,
} from '../c2/thread-routes.js'
import {
  handleAppFeedbackTarget,
  handleThreadCreateImageUpload,
  handleWorkspaceActivity,
  handleWorkspaceArtifact,
  handleWorkspaceArtifactList,
  handleWorkspaceClose,
  handleWorkspaceDone,
  handleWorkspaceEdit,
  handleWorkspacePin,
  handleWorkspaceReopen,
  handleWorkspaceSource,
  handleWorkspaceTask,
  handleWorkspaceThought,
  handleWorkspaceThoughtEdit,
  handleWorkspaceThoughtImage,
  handleWorkspaceThoughtImageUpload,
  handleWorkspaceTimeline,
} from '../c2/thread-workspace-routes.js'
import { handleMeasurementsCheck, handleMeasurementsProject } from '../fitkit/measurements-wire.js'
import { handlePatchAdminAgentProfile } from '../handlers/admin-agent-profile.js'
import { handleGetAdminAgentSystemPrompt } from '../handlers/admin-agent-system-prompt.js'
import { handleGetAdminAgentDetail } from '../handlers/admin-agents-detail.js'
import { handleGetAdminAgent, handlePatchAdminAgent } from '../handlers/admin-agents.js'
import { handleListProjectMemberships } from '../handlers/admin-memberships.js'
import { handleGetAdminProjectDetail } from '../handlers/admin-projects-detail.js'
import { handleGetAdminProject, handleSetProjectDefaultAgent } from '../handlers/admin-projects.js'
import { handleInspectAgentSelection } from '../handlers/agent-inspection.js'
import { handleRequeueDelivery } from '../handlers/delivery-requeue.js'
import {
  handleFitkitHistory,
  handleFitkitProject,
  handleFitkitRevisions,
} from '../handlers/fitkit.js'
import { handleAckGatewayDelivery } from '../handlers/gateway-deliveries-ack.js'
import { handleFailGatewayDelivery } from '../handlers/gateway-deliveries-fail.js'
import { handleGetGatewayDelivery } from '../handlers/gateway-deliveries-get.js'
import { handleStreamGatewayDeliveries } from '../handlers/gateway-deliveries-stream.js'
import { handleGetInputAttempt } from '../handlers/input-attempts-get.js'
import { handleCancelLedgerInput } from '../handlers/ledger-input-cancel.js'
import { handleGetMediaAttachment } from '../handlers/media-attachments.js'
import { handleMobileApi } from '../handlers/mobile-apis.js'
import { handleMobileAttachInfo } from '../handlers/mobile-attach-info.js'
import { handleMobileImageRead, handleMobileImageUpload } from '../handlers/mobile-image-upload.js'
import {
  handleMobileInputList,
  handleMobileInputLookup,
} from '../handlers/mobile-input-outcomes.js'
import {
  handleJobhuntAsk,
  handleJobhuntDecision,
  handleJobhuntLead,
  handleJobhuntResume,
  handleJobhuntResumePdf,
  handleJobhuntWording,
  handleJobhuntWordingDecision,
} from '../handlers/mobile-jobhunt.js'
import { handleMobileMessageFile } from '../handlers/mobile-message-files.js'
import {
  handleDeleteMobilePluginErrors,
  handleGetMobilePluginErrors,
  handleMobilePluginAsset,
  handleMobilePluginCall,
  handleMobilePluginPage,
  handlePostMobilePluginError,
} from '../handlers/mobile-plugins.js'
import { handleMobileInput, handleMobileInterrupt } from '../handlers/mobile-session-access.js'
import {
  handleMobileRevival,
  handleMobileRevivalEligibility,
  handleMobileRevivalStatus,
} from '../handlers/mobile-session-revival.js'
import { handleMobileRestart, handleMobileRestartV2 } from '../handlers/mobile-sessions-restart.js'
import { handleMobileToolImage } from '../handlers/mobile-tool-image.js'
import {
  handleArchiveMobileWidget,
  handleEditMobileWidget,
  handleGetMobileWidget,
  handlePatchMobileWidgetState,
  handlePostMobileWidgetError,
  handlePutMobileWidgetHtml,
  handlePutMobileWidgetTarget,
  handleSendMobileWidget,
} from '../handlers/mobile-widgets.js'
import { handleCancelRun } from '../handlers/runs-cancel.js'
import { handleGetRun } from '../handlers/runs-get.js'
import {
  handleListRunOutboundAttachments,
  handlePostRunOutboundAttachment,
  handlePostRunOutboundMessage,
} from '../handlers/runs-outbound-attachments.js'
import { handleSessionEvents } from '../handlers/sessions-events.js'
import { handleGetSession } from '../handlers/sessions-get.js'
import { handleInterruptSession } from '../handlers/sessions-interrupt.js'
import { handleListSessionRuns } from '../handlers/sessions-runs.js'
import {
  handleCompleteWorkflowParticipantRun,
  handleFailWorkflowParticipantRun,
} from '../handlers/workflow-participant-runs.js'
import { handleGetWrkqProjectTimeline } from '../handlers/wrkq-project-timeline.js'
import { handleGetWrkqTask } from '../handlers/wrkq-tasks.js'
import { withActorAndAuthz } from '../middleware/actor-and-authz.js'

import { mutatingRouteSpecs } from './mutating-routes.js'
import type { RouteHandler, RouteParams } from './route-context.js'

export type ParamRoute = {
  method: string
  /** The registered template (`/v1/runs/:runId`), logged as the request's `route`. */
  template: string
  pattern: RegExp
  extract(pathname: string): RouteParams | undefined
  handler: RouteHandler
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function createParamRoute(
  method: string,
  template: string,
  handler: RouteHandler,
  { decode = true } = {}
): ParamRoute {
  const segments = template.split('/').filter((segment) => segment.length > 0)
  const paramNames: string[] = []
  let rest: string | undefined
  const pattern = new RegExp(
    `^/${segments
      .map((segment, index) => {
        // A final `*name` captures the rest of the path, slashes included, still encoded.
        if (segment.startsWith('*') && index === segments.length - 1) {
          rest = segment.slice(1)
          paramNames.push(rest)
          return '(.+)'
        }
        if (!segment.startsWith(':')) {
          return escapeRegExp(segment)
        }

        paramNames.push(segment.slice(1))
        return '([^/]+)'
      })
      .join('/')}$`
  )

  return {
    method,
    template,
    pattern,
    handler,
    extract(pathname: string): RouteParams | undefined {
      const match = pathname.match(pattern)
      if (match === null) {
        return undefined
      }

      return paramNames.reduce<RouteParams>((params, name, index) => {
        const raw = match[index + 1] as string
        params[name] = name === rest || !decode ? raw : decodeURIComponent(raw)
        return params
      }, {})
    },
  }
}

export function buildParamRoutes(): ParamRoute[] {
  const withSpec = (method: string, template: string, handler: RouteHandler): RouteHandler => {
    const spec = mutatingRouteSpecs[`${method} ${template}`]
    return spec === undefined ? handler : withActorAndAuthz(spec, handler)
  }

  return [
    createParamRoute(
      'GET',
      '/v2/mobile/fitkit/measurements/checks/:check',
      handleMeasurementsCheck,
      { decode: false }
    ),
    createParamRoute(
      'GET',
      '/v2/mobile/fitkit/measurements/projects/:project',
      handleMeasurementsProject,
      {
        decode: false,
      }
    ),
    createParamRoute('GET', '/v1/fitkit/plays/:play/history', handleFitkitHistory),
    createParamRoute('GET', '/v1/fitkit/standards/:scope/:slug/revisions', handleFitkitRevisions),
    createParamRoute('GET', '/v1/fitkit/projects/:name', handleFitkitProject),
    createParamRoute('POST', DESIGN_OPEN, handleDesignOpen),
    createParamRoute('GET', DESIGN_COMMENTS, handleDesignComments),
    createParamRoute('POST', DESIGN_COMMENTS, handleDesignComments),
    createParamRoute('PATCH', `${DESIGN_COMMENTS}/:id`, handleDesignComments),
    appFeedbackRoute(APP_FEEDBACK_ROUTES.target, handleAppFeedbackTarget),
    appFeedbackRoute(APP_FEEDBACK_ROUTES.upload, handleWorkspaceThoughtImageUpload),
    appFeedbackRoute(APP_FEEDBACK_ROUTES.thought, handleWorkspaceThought),
    createParamRoute('GET', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('HEAD', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('POST', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('PUT', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('PATCH', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('DELETE', '/v1/mobile/apis/:apiId/*path', handleMobileApi),
    createParamRoute('GET', '/v1/mobile/jobhunt/leads/:id', handleJobhuntLead),
    createParamRoute('POST', '/v1/mobile/jobhunt/leads/:id/decision', handleJobhuntDecision),
    createParamRoute('POST', '/v1/mobile/jobhunt/leads/:id/ask', handleJobhuntAsk),
    createParamRoute('GET', '/v1/mobile/jobhunt/wordings/:id', handleJobhuntWording),
    createParamRoute(
      'POST',
      '/v1/mobile/jobhunt/wordings/:id/decision',
      handleJobhuntWordingDecision
    ),
    createParamRoute('GET', '/v1/mobile/jobhunt/resumes/:jobId', handleJobhuntResume),
    createParamRoute('GET', '/v1/mobile/jobhunt/resumes/:jobId/pdf', handleJobhuntResumePdf),
    createParamRoute('GET', '/v1/mobile/plugins/:plugin/pages/:page', handleMobilePluginPage),
    createParamRoute('POST', '/v1/mobile/plugins/:plugin/pages/:page/call', handleMobilePluginCall),
    createParamRoute(
      'GET',
      '/v1/mobile/plugins/:plugin/pages/:page/errors',
      handleGetMobilePluginErrors
    ),
    createParamRoute(
      'POST',
      '/v1/mobile/plugins/:plugin/pages/:page/errors',
      handlePostMobilePluginError
    ),
    createParamRoute(
      'DELETE',
      '/v1/mobile/plugins/:plugin/pages/:page/errors',
      handleDeleteMobilePluginErrors
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/plugins/:plugin/pages/:page/asset/*ref',
      handleMobilePluginAsset
    ),
    createParamRoute(
      'HEAD',
      '/v1/mobile/plugins/:plugin/pages/:page/asset/*ref',
      handleMobilePluginAsset
    ),
    createParamRoute('POST', '/admin/agents/:agentId/inspect', handleInspectAgentSelection),
    createParamRoute(
      'GET',
      '/v1/gateway/:gatewayId/deliveries/stream',
      handleStreamGatewayDeliveries
    ),
    createParamRoute('GET', '/v1/gateway/deliveries/:deliveryRequestId', handleGetGatewayDelivery),
    createParamRoute(
      'POST',
      '/v1/gateway/deliveries/:deliveryRequestId/ack',
      withSpec('POST', '/v1/gateway/deliveries/:deliveryRequestId/ack', handleAckGatewayDelivery)
    ),
    createParamRoute(
      'POST',
      '/v1/gateway/deliveries/:deliveryRequestId/fail',
      withSpec('POST', '/v1/gateway/deliveries/:deliveryRequestId/fail', handleFailGatewayDelivery)
    ),
    createParamRoute('GET', '/v1/admin/agents/:agentId', handleGetAdminAgent),
    createParamRoute('GET', '/v1/admin/agents/:agentId/detail', handleGetAdminAgentDetail),
    createParamRoute(
      'GET',
      '/v1/admin/agents/:agentId/system-prompt',
      handleGetAdminAgentSystemPrompt
    ),
    createParamRoute(
      'PATCH',
      '/v1/admin/agents/:agentId',
      withSpec('PATCH', '/v1/admin/agents/:agentId', handlePatchAdminAgent)
    ),
    createParamRoute(
      'PATCH',
      '/v1/admin/agents/:agentId/profile',
      withSpec('PATCH', '/v1/admin/agents/:agentId/profile', handlePatchAdminAgentProfile)
    ),
    createParamRoute('GET', '/v1/admin/projects/:projectId', handleGetAdminProject),
    createParamRoute('GET', '/v1/admin/projects/:projectId/detail', handleGetAdminProjectDetail),
    createParamRoute(
      'POST',
      '/v1/admin/projects/:projectId/default-agent',
      withSpec('POST', '/v1/admin/projects/:projectId/default-agent', handleSetProjectDefaultAgent)
    ),
    createParamRoute(
      'GET',
      '/v1/admin/projects/:projectId/memberships',
      handleListProjectMemberships
    ),
    createParamRoute('GET', '/v1/input-attempts/:inputAttemptId', handleGetInputAttempt),
    createParamRoute(
      'POST',
      '/v1/gateway/deliveries/:deliveryRequestId/requeue',
      withSpec('POST', '/v1/gateway/deliveries/:deliveryRequestId/requeue', handleRequeueDelivery)
    ),
    createParamRoute('GET', '/v1/wrkq/tasks/:taskId', handleGetWrkqTask),
    createParamRoute('GET', '/v1/wrkq/projects/:project/timeline', handleGetWrkqProjectTimeline),
    createParamRoute('GET', '/v1/runs/:runId', handleGetRun),
    createParamRoute('GET', '/v1/media/attachments/:spoolId/:filename', handleGetMediaAttachment),
    createParamRoute(
      'GET',
      '/v1/runs/:runId/outbound-attachments',
      handleListRunOutboundAttachments
    ),
    createParamRoute(
      'POST',
      '/v1/runs/:runId/outbound-attachments',
      handlePostRunOutboundAttachment
    ),
    createParamRoute(
      'POST',
      '/v1/runs/:runId/outbound-messages',
      withSpec('POST', '/v1/runs/:runId/outbound-messages', handlePostRunOutboundMessage)
    ),
    createParamRoute('POST', '/v1/runs/:runId/cancel', handleCancelRun),
    createParamRoute(
      'POST',
      '/v1/interface/ledger-inputs/:envelopeId/cancel',
      handleCancelLedgerInput
    ),
    createParamRoute('GET', '/v1/sessions/:sessionId', handleGetSession),
    createParamRoute('GET', '/v1/sessions/:sessionId/runs', handleListSessionRuns),
    createParamRoute('POST', '/v1/sessions/:sessionId/interrupt', handleInterruptSession),
    createParamRoute('GET', '/v1/sessions/:sessionId/events', handleSessionEvents),
    createParamRoute(
      'POST',
      '/v1/workflow-participant-runs/:runId/complete',
      handleCompleteWorkflowParticipantRun
    ),
    createParamRoute(
      'POST',
      '/v1/workflow-participant-runs/:runId/fail',
      handleFailWorkflowParticipantRun
    ),
    createParamRoute('GET', '/v1/c2/threads/:id', handleThreadRead),
    createParamRoute('PATCH', '/v1/c2/threads/:id', handleThreadEdit),
    createParamRoute('POST', '/v1/c2/threads/:id/open', handleThreadOpen),
    createParamRoute('POST', '/v1/c2/threads/:id/close', handleThreadClose),
    createParamRoute('POST', '/v1/c2/threads/:id/rebind', handleThreadRebind),
    createParamRoute('POST', '/v1/c2/threads/:id/reopen', handleWorkspaceReopen),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id', handleMobileThreadRead),
    createParamRoute(
      'POST',
      '/v1/c2/threads/create-image-uploads/:requestId',
      handleThreadCreateImageUpload
    ),
    createParamRoute(
      'POST',
      '/v1/mobile/c2/threads/create-image-uploads/:requestId',
      handleThreadCreateImageUpload
    ),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/actions', handleScopedC2Action),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/open', handleMobileThreadOpen),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/vesta/open', handleMobileThreadVestaOpen),
    createParamRoute('GET', '/v1/c2/threads/:id/activity', handleWorkspaceActivity),
    createParamRoute('GET', '/v1/c2/threads/:id/done', handleWorkspaceDone),
    createParamRoute('GET', '/v1/c2/threads/:id/timeline', handleWorkspaceTimeline),
    createParamRoute('GET', '/v1/c2/threads/:id/sources', handleWorkspaceSource),
    createParamRoute('GET', '/v1/c2/threads/:id/tasks/:tid/artifacts', handleWorkspaceArtifactList),
    createParamRoute(
      'GET',
      '/v1/c2/threads/:id/tasks/:tid/artifacts/*path',
      handleWorkspaceArtifact
    ),
    createParamRoute('POST', '/v1/c2/threads/:id/thoughts', handleWorkspaceThought),
    createParamRoute('POST', '/v1/c2/threads/:id/pins', handleWorkspacePin),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/activity', handleWorkspaceActivity),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/tasks/:tid', handleWorkspaceTask),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/done', handleWorkspaceDone),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/timeline', handleWorkspaceTimeline),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/sources', handleWorkspaceSource),
    createParamRoute(
      'GET',
      '/v1/mobile/c2/threads/:id/tasks/:tid/artifacts',
      handleWorkspaceArtifactList
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/c2/threads/:id/tasks/:tid/artifacts/*path',
      handleWorkspaceArtifact
    ),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/thoughts', handleWorkspaceThought),
    createParamRoute(
      'PATCH',
      '/v1/mobile/c2/threads/:id/thoughts/:commentId',
      handleWorkspaceThoughtEdit
    ),
    createParamRoute(
      'POST',
      '/v1/mobile/c2/threads/:id/thought-image-uploads',
      handleWorkspaceThoughtImageUpload
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/c2/threads/:id/thought-images/:attachmentId',
      handleWorkspaceThoughtImage
    ),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/pins', handleWorkspacePin),
    createParamRoute('PATCH', '/v1/mobile/c2/threads/:id', handleWorkspaceEdit),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/close', handleWorkspaceClose),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/reopen', handleWorkspaceReopen),
    createParamRoute('POST', '/v1/c2/threads/:id/asks', handleThreadAsk),
    createParamRoute('GET', '/v1/c2/threads/:id/exchanges', handleThreadExchanges),
    createParamRoute('POST', '/v1/c2/threads/:id/proposals/accept', handleThreadProposalAccept),
    createParamRoute('POST', '/v1/c2/threads/:id/proposals/decline', handleThreadProposalDecline),
    createParamRoute('POST', '/v1/c2/threads/:id/tasks/link', handleThreadLink),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/asks', handleThreadAsk),
    createParamRoute('GET', '/v1/mobile/c2/threads/:id/exchanges', handleThreadExchanges),
    createParamRoute(
      'POST',
      '/v1/mobile/c2/threads/:id/proposals/accept',
      handleThreadProposalAccept
    ),
    createParamRoute(
      'POST',
      '/v1/mobile/c2/threads/:id/proposals/decline',
      handleThreadProposalDecline
    ),
    createParamRoute('POST', '/v1/mobile/c2/threads/:id/tasks/link', handleThreadLink),
    createParamRoute('GET', '/v1/mobile/c2/actions/:requestId', handleC2V1Gone),
    createParamRoute('GET', '/v1/mobile/c2/artifacts/:id', handleC2V1Gone),
    createParamRoute('GET', '/v1/mobile/c2/v2/actions/:requestId', handleC2Reconcile),
    createParamRoute('GET', '/v1/mobile/c2/v2/artifacts/:id', handleC2Artifact),
    createParamRoute('POST', '/v1/mobile/sessions/:hostSessionId/input', handleMobileInput),
    createParamRoute('POST', '/v1/mobile/sessions/:hostSessionId/uploads', handleMobileImageUpload),
    createParamRoute(
      'GET',
      '/v1/mobile/sessions/:hostSessionId/uploads/:uploadId',
      handleMobileImageRead
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/sessions/:hostSessionId/images/:hrcSeq',
      handleMobileToolImage
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/sessions/:hostSessionId/files/:hrcSeq/:index',
      handleMobileMessageFile
    ),
    createParamRoute('GET', '/v1/mobile/sessions/:hostSessionId/inputs', handleMobileInputList),
    createParamRoute(
      'GET',
      '/v1/mobile/sessions/:hostSessionId/inputs/:clientInputId',
      handleMobileInputLookup
    ),
    createParamRoute('POST', '/v1/mobile/sessions/:hostSessionId/interrupt', handleMobileInterrupt),
    createParamRoute('POST', '/v1/mobile/sessions/:hostSessionId/restart', handleMobileRestart),
    createParamRoute('POST', '/v2/mobile/sessions/:hostSessionId/restart', handleMobileRestartV2),
    createParamRoute(
      'GET',
      '/v2/mobile/sessions/:hostSessionId/revival',
      handleMobileRevivalEligibility
    ),
    createParamRoute('POST', '/v2/mobile/sessions/:hostSessionId/revival', handleMobileRevival),
    createParamRoute(
      'GET',
      '/v2/mobile/sessions/:hostSessionId/revival/requests/:requestId',
      handleMobileRevivalStatus
    ),
    createParamRoute(
      'GET',
      '/v1/mobile/sessions/:hostSessionId/attach-info',
      handleMobileAttachInfo
    ),
    createParamRoute('GET', '/v1/mobile/widgets/:id', handleGetMobileWidget),
    createParamRoute('DELETE', '/v1/mobile/widgets/:id', handleArchiveMobileWidget),
    createParamRoute('PUT', '/v1/mobile/widgets/:id/html', handlePutMobileWidgetHtml),
    createParamRoute('POST', '/v1/mobile/widgets/:id/edit', handleEditMobileWidget),
    createParamRoute('PATCH', '/v1/mobile/widgets/:id/state', handlePatchMobileWidgetState),
    createParamRoute('PUT', '/v1/mobile/widgets/:id/target', handlePutMobileWidgetTarget),
    createParamRoute('POST', '/v1/mobile/widgets/:id/errors', handlePostMobileWidgetError),
    createParamRoute('POST', '/v1/mobile/widgets/:id/send', handleSendMobileWidget),
  ]
}

function appFeedbackRoute(
  { method, template }: { method: string; template: string },
  handler: RouteHandler
): ParamRoute {
  const route = createParamRoute(method, template, handler)
  return {
    ...route,
    extract: (pathname) =>
      appFeedbackProject(method, pathname) === undefined ? undefined : route.extract(pathname),
  }
}

export function matchParamRoute(
  routes: readonly ParamRoute[],
  method: string,
  pathname: string
): { handler: RouteHandler; params: RouteParams; template: string } | undefined {
  for (const route of routes) {
    if (route.method !== method) {
      continue
    }

    const params = route.extract(pathname)
    if (params !== undefined) {
      return {
        handler: route.handler,
        params,
        template: route.template,
      }
    }
  }

  return undefined
}

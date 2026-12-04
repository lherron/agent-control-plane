/** Typed projector refusals; mobile handlers map `code` and `status` onto the wire. */

export class MobileTimelineMalformedCursorError extends Error {
  readonly code = 'malformed_request'
  readonly status = 400
}

export class MobileTimelineCursorInvalidError extends Error {
  readonly code = 'cursor_invalid'
  readonly status = 409
}

export class MobileTimelineSourceViewUnavailableError extends Error {
  readonly code = 'timeline_unavailable'
  readonly status = 503
}

export class MobileTimelineItemOversizeError extends Error {
  readonly code = 'timeline_item_oversize'
  readonly status = 422
}

/**
 * A captured producer head at the top of the representable range leaves no
 * exclusive `head + 1` frontier to mint. Failing here keeps the alternative —
 * wrapping or silently skipping the head — off the table.
 */
export class MobileTimelineSourcePositionExhaustedError extends Error {
  readonly code = 'projection_reset'
  readonly status = 409
}

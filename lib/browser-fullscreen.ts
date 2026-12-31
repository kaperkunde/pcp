/**
 * Pure rules for the live view's picture: how big it is drawn in full
 * screen, where a point on it is in the tab's viewport, and how a finger
 * dragging on it, in full screen or not, becomes the page scrolling. The picture is only
 * scaled for the owner's eyes; the tab keeps its own viewport.
 */

export type Size = { width: number; height: number }

/** The part of a screen frame the page itself sits in (see `FrameMetadata`). */
export type FrameBox = {
  deviceWidth?: number
  deviceHeight?: number
  offsetTop?: number
}

/** The largest size with the picture's proportions that fits the screen. */
export function fitSize(frame: Size, screen: Size): Size {
  if (!(
    frame.width > 0 &&
    frame.height > 0 &&
    screen.width > 0 &&
    screen.height > 0
  )) {
    return { width: 0, height: 0 }
  }

  const scale = Math.min(
    screen.width / frame.width,
    screen.height / frame.height,
  )

  return {
    width: Math.floor(frame.width * scale),
    height: Math.floor(frame.height * scale),
  }
}

/**
 * Where a pointer on the drawn picture is in the tab's viewport, in CSS
 * pixels, whatever size the picture is drawn at.
 */
export function mapPoint(
  rect: { left: number; top: number; width: number; height: number },
  frame: FrameBox | null,
  fallback: Size,
  client: { clientX: number; clientY: number },
): { x: number; y: number } {
  const width = frame?.deviceWidth ?? fallback.width
  const height = frame?.deviceHeight ?? fallback.height

  return {
    x: ((client.clientX - rect.left) * width) / rect.width,
    y:
      ((client.clientY - rect.top) * height) / rect.height -
      (frame?.offsetTop ?? 0),
  }
}

/** A touch that moves less than this many screen pixels is still a tap. */
export const TAP_SLOP_PX = 8

/** A finger that stays where it came down this long presses the mouse. */
export const HOLD_MS = 500

export function pastTapSlop(
  from: { x: number; y: number },
  to: { x: number; y: number },
): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > TAP_SLOP_PX
}

/**
 * The wheel delta, in the page's pixels, for a finger that moved from one
 * screen point to another: the page follows the finger, so dragging up
 * scrolls down.
 */
export function dragToWheel(
  from: { x: number; y: number },
  to: { x: number; y: number },
  drawn: Size,
  frame: Size,
): { dx: number; dy: number } {
  if (!(drawn.width > 0 && drawn.height > 0)) return { dx: 0, dy: 0 }

  return {
    dx: ((from.x - to.x) * frame.width) / drawn.width,
    dy: ((from.y - to.y) * frame.height) / drawn.height,
  }
}

/** How long the overlay buttons stay tucked away after the last scroll. */
export const OVERLAY_TUCK_MS = 1500

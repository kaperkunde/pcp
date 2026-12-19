import { describe, expect, it } from "vitest"

import {
  dragToWheel,
  fitSize,
  mapPoint,
  pastTapSlop,
  TAP_SLOP_PX,
} from "@/lib/browser-fullscreen"

describe("fitSize", () => {
  it("fits a wide picture to a narrow screen by its width", () => {
    expect(
      fitSize({ width: 1280, height: 800 }, { width: 390, height: 844 }),
    ).toEqual({
      width: 390,
      height: 243,
    })
  })

  it("fits by height on a screen that is wider than the picture", () => {
    expect(
      fitSize({ width: 1280, height: 800 }, { width: 2000, height: 800 }),
    ).toEqual({
      width: 1280,
      height: 800,
    })
    expect(
      fitSize({ width: 1280, height: 800 }, { width: 3000, height: 1000 }),
    ).toEqual({
      width: 1600,
      height: 1000,
    })
  })

  it("never draws bigger than the screen and keeps the proportions", () => {
    const size = fitSize(
      { width: 1280, height: 800 },
      { width: 1000, height: 900 },
    )
    expect(size.width).toBeLessThanOrEqual(1000)
    expect(size.height).toBeLessThanOrEqual(900)
    expect(Math.abs(size.width / size.height - 1.6)).toBeLessThan(0.01)
  })

  it("answers nothing for a screen or picture with no size", () => {
    expect(
      fitSize({ width: 0, height: 800 }, { width: 100, height: 100 }),
    ).toEqual({
      width: 0,
      height: 0,
    })
    expect(
      fitSize({ width: 1280, height: 800 }, { width: 0, height: 100 }),
    ).toEqual({
      width: 0,
      height: 0,
    })
  })
})

describe("mapPoint", () => {
  const fallback = { width: 1280, height: 800 }

  it("maps the picture's corners to the viewport's", () => {
    const rect = { left: 0, top: 0, width: 640, height: 400 }
    expect(mapPoint(rect, null, fallback, { clientX: 0, clientY: 0 })).toEqual({
      x: 0,
      y: 0,
    })
    expect(
      mapPoint(rect, null, fallback, { clientX: 640, clientY: 400 }),
    ).toEqual({
      x: 1280,
      y: 800,
    })
  })

  it("accounts for where the picture sits on the screen (letterboxed)", () => {
    const rect = { left: 100, top: 50, width: 640, height: 400 }
    expect(
      mapPoint(rect, null, fallback, { clientX: 420, clientY: 250 }),
    ).toEqual({
      x: 640,
      y: 400,
    })
  })

  it("uses the frame's own size and the browser's top offset", () => {
    const rect = { left: 0, top: 0, width: 500, height: 500 }
    const frame = { deviceWidth: 1000, deviceHeight: 1000, offsetTop: 20 }
    expect(
      mapPoint(rect, frame, fallback, { clientX: 250, clientY: 250 }),
    ).toEqual({
      x: 500,
      y: 480,
    })
  })
})

describe("touch scrolling", () => {
  it("scrolls the page the way the finger drags it", () => {
    const drawn = { width: 640, height: 400 }
    const frame = { width: 1280, height: 800 }
    expect(
      dragToWheel({ x: 10, y: 200 }, { x: 10, y: 150 }, drawn, frame),
    ).toEqual({
      dx: 0,
      dy: 100,
    })
    expect(
      dragToWheel({ x: 10, y: 100 }, { x: 40, y: 100 }, drawn, frame),
    ).toEqual({
      dx: -60,
      dy: 0,
    })
  })

  it("does not divide by a picture with no size", () => {
    expect(
      dragToWheel(
        { x: 0, y: 0 },
        { x: 5, y: 5 },
        { width: 0, height: 0 },
        { width: 1, height: 1 },
      ),
    ).toEqual({ dx: 0, dy: 0 })
  })

  it("keeps a small wobble a tap", () => {
    expect(pastTapSlop({ x: 0, y: 0 }, { x: 3, y: 3 })).toBe(false)
    expect(pastTapSlop({ x: 0, y: 0 }, { x: TAP_SLOP_PX + 1, y: 0 })).toBe(true)
  })
})

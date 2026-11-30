export function hasCanvas2D() {
  if (typeof HTMLCanvasElement === "undefined" || typeof CanvasRenderingContext2D === "undefined") {
    return false
  }
  try {
    return Boolean(document.createElement("canvas").getContext("2d"))
  } catch {
    return false
  }
}

export function normalizeBboxRect(
  bbox: readonly number[] | null | undefined,
  pageWidth: number,
  pageHeight: number,
) {
  if (
    bbox?.length !== 4 ||
    !bbox.every(Number.isFinite) ||
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth <= 0 ||
    pageHeight <= 0
  ) {
    return null
  }

  const [x0, y0, x1, y1] = bbox
  const maxX = Math.max(x0, x1)
  const maxY = Math.max(y0, y1)
  let widthScale = pageWidth
  let heightScale = pageHeight
  if (maxX <= 1 && maxY <= 1) {
    widthScale = heightScale = 1
  } else if (
    (maxX > pageWidth * 1.05 || maxY > pageHeight * 1.05) &&
    maxX <= 1000 &&
    maxY <= 1000
  ) {
    widthScale = heightScale = 1000
  }

  const clamp = (value: number) => Math.max(0, Math.min(1, value))
  const left = clamp(Math.min(x0, x1) / widthScale)
  const top = clamp(Math.min(y0, y1) / heightScale)
  const width = clamp(maxX / widthScale) - left
  const height = clamp(maxY / heightScale) - top
  return width > 0 && height > 0 ? { left, top, width, height } : null
}

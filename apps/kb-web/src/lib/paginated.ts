const batchSize = 50

export async function collectPages<T>(
  load: (page: number, pageSize: number) => Promise<{ items: T[]; total: number }>,
) {
  const first = await load(1, batchSize)
  const items = [...first.items]
  for (let page = 2; (page - 1) * batchSize < first.total; page++) {
    const next = await load(page, batchSize)
    items.push(...next.items)
  }
  return items
}

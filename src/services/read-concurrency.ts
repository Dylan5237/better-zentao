// 限制同一清单进入实例队列的在途数量。每次读完即补位，按输入顺序汇总，
// 不因某一条较慢而闲置其他通道。实际上游并发和撤权仍由客户端控制。
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const result = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          result[index] = await run(items[index]!);
        } catch (error) {
          next = items.length;
          throw error;
        }
      }
    }),
  );
  return result;
}

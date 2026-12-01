// The warnings that name this worker. The process's warnings also hold those
// of the tests that run beside it (ADR 0026 of @zukhruf/nx), and a
// SqliteJobQueueWarning ends its detail with the id of its worker, which is
// its own.
export function ofWorker(warnings: readonly Error[], worker: string): Error[] {
  return warnings.filter((warning) =>
    String(Reflect.get(warning, 'detail')).endsWith(`worker: ${worker}`),
  );
}

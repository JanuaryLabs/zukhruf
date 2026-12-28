/** The end of onSignal in server.ts, as node-app wrote it from 0.8.841 to 0.8.858. */
export const stopWithSpansFirst = `    // Before the logs: it logs a failed export.
    await shutdownTelemetry();
    await flushLogs();
`;

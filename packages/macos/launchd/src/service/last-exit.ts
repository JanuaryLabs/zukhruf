/** How the last run of a service ended. While the service runs, it is the end of the run before. */
export type LastExit =
  /** No run has ended since launchd loaded the service. */
  | { readonly kind: 'never exited' }
  /** Also 78 (EX_CONFIG) when the file of the program is missing or not executable. */
  | { readonly kind: 'code'; readonly code: number }
  /** The number of the process signal, such as 9 for SIGKILL. */
  | { readonly kind: 'signal'; readonly signal: number }
  /** macOS ended it, and launchd names the reason, such as 'JETSAM_REASON_MEMORY_IDLE_EXIT'. */
  | { readonly kind: 'system'; readonly reason: string }
  /** launchd does not say how, or says it in a form that the package does not know. */
  | { readonly kind: 'unknown' };

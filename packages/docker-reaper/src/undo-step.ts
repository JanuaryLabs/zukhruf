/** What undoes a change of this process, also when the process ended first. Its disposal undoes the change and removes the step. */
export interface UndoStep extends AsyncDisposable {
  /** Removes the step and keeps the change. */
  keep(): Promise<void>;
}

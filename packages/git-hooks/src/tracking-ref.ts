// The remote-tracking ref of a branch on `remote`: where git keeps what it last
// saw of the branch of the same name there (the upstream of ADR 0008).
// `branch` is the full name of the ref, such as `refs/heads/main`.
export function trackingRef(remote: string, branch: string): string {
  return `refs/remotes/${remote}/${branch.replace(/^refs\/heads\//, '')}`;
}

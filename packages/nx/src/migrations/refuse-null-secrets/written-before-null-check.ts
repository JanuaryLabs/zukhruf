/** The validation of ghcr_pull_token in variables.tf, as dokploy wrote it before #11816. */
export const validationWithoutNull = `  validation {
    condition     = length(var.ghcr_pull_token) > 0
    error_message = "The GHCR pull token is empty: set the GHCR_PULL_TOKEN secret."
  }
`;

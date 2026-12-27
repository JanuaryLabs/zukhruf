# The compose.yml of a workspace, with the env map that the dokploy generator
# writes. Plan runs only, as in compose.tftest.hcl.
mock_provider "dokploy" {}

mock_provider "random" {
  mock_resource "random_password" {
    defaults = {
      result = "s3cret"
    }
  }
}

variables {
  name              = "acme"
  description       = "acme at acme.example.com - managed by OpenTofu"
  app               = "backend"
  compose_file      = <<-EOT
    services:
      backend:
        extends:
          service: backend-build$${BACKEND_IMAGE:+-off}
        image: $${BACKEND_IMAGE:-acme-backend$${BACKEND_WATCH:+-watch}}
      backend-build-off:
        environment:
          CONNECTION_STRING: $${BACKEND_CONNECTION_STRING:-postgresql://postgres:$${POSTGRES_PASSWORD:-postgres}@database:5432/acme}
        labels:
          - traefik.docker.network=$${TRAEFIK_NETWORK:-$${COMPOSE_PROJECT_NAME}_traefik}
          - traefik.http.routers.acme-web.rule=Host(`$${PUBLIC_HOST:-}`)
    networks:
      traefik:
        external: $${TRAEFIK_NETWORK_EXTERNAL:-false}
        name: $${TRAEFIK_NETWORK:-$${COMPOSE_PROJECT_NAME}_traefik}
  EOT
  postgres_password = true
  env = {
    COMPOSE_PROFILES         = "backend,database,migrate"
    BACKEND_IMAGE            = "ghcr.io/acme/acme-backend:latest"
    BACKEND_ENV_FILE         = ".env"
    MIGRATE_IMAGE            = "ghcr.io/acme/acme-migrate:latest"
    MIGRATE_REQUIRED         = "true"
    TRAEFIK_NETWORK          = "dokploy-network"
    TRAEFIK_NETWORK_EXTERNAL = "true"
    PUBLIC_HOST              = "acme.example.com"
    ALLOWED_ORIGINS          = "https://acme.example.com"
    DEPLOYMENT_ENVIRONMENT   = "production"
  }
}

run "the_one_file_is_stored_with_the_env_of_production" {
  command = plan

  assert {
    condition     = dokploy_compose.this.compose_file_content == var.compose_file
    error_message = "The stored compose is not the file of the workspace."
  }

  assert {
    condition     = strcontains(dokploy_compose.this.env, "COMPOSE_PROFILES=backend,database,migrate\n") && strcontains(dokploy_compose.this.env, "\nPOSTGRES_PASSWORD=s3cret\n")
    error_message = "The env does not have the profiles of production and the password of the module."
  }
}

# dokploy-stack

An OpenTofu module that stores a raw compose in Dokploy: the project, its adopted `production` environment, the compose with its env, and, when asked, a Postgres password and a GHCR registry. A host's `infra/` calls it from the root module that `@zukhruf/nx:dokploy` writes once. [ADR 0015](../../docs/adr/0015-an-opentofu-module-of-zukhruf-holds-the-dokploy-delivery-and-the-dokploy-generator-writes-infra-once.md) has the decisions and their reasons.

## Use it

```hcl
module "stack" {
  source = "git::https://github.com/JanuaryLabs/zukhruf.git//packages/nx/opentofu/dokploy-stack?ref=main"

  name         = "meddit"
  description  = "meddit at meddit.<server ipv4>.sslip.io - managed by OpenTofu"
  app          = "backend"
  compose_file = file("${path.module}/../../../../compose.yml")
  registry     = { username = "ezzabuzaid", password = var.ghcr_pull_token }

  postgres_password = true

  env = {
    COMPOSE_PROFILES         = "backend,database,migrate"
    BACKEND_IMAGE            = "ghcr.io/ezzabuzaid/meddit-backend:latest"
    BACKEND_ENV_FILE         = ".env"
    MIGRATE_IMAGE            = "ghcr.io/ezzabuzaid/meddit-migrate:latest"
    MIGRATE_REQUIRED         = "true"
    TRAEFIK_NETWORK          = "dokploy-network"
    TRAEFIK_NETWORK_EXTERNAL = "true"
    PUBLIC_HOST              = local.host
    RESEND_API_KEY           = var.resend_api_key
    # Generators add env keys above this line.
  }
}
```

The host configures the `dokploy` and `random` providers. The module configures none, and requires `registry.terraform.io/ahmedali6/dokploy` (`~> 0.8`) and `hashicorp/random` (`~> 3.6`), so the host's lock file has both, even without `postgres_password`.

The ref is `main`, as zukhruf's actions are called. A change to the module reaches each host on its next deploy, with no commit in the host. A local `tofu init` keeps the checkout it fetched first; `tofu init -upgrade` fetches `main` again.

## Inputs

| Input               | Type                                               | Default | Rule                                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`              | `string`                                           | none    | `^[a-z][a-z0-9-]*$`. The Dokploy project; the registry is `<name>-ghcr`.                                                                                                                                                |
| `description`       | `string`                                           | none    | Not empty. Keep it as it is: a change replaces the environment.                                                                                                                                                         |
| `app`               | `string`                                           | none    | `^[a-z][a-z0-9-]*$`. The name of the compose.                                                                                                                                                                           |
| `compose_file`      | `string`                                           | none    | YAML. Each `${NAME}` with no default in it is a key of the env file.                                                                                                                                                    |
| `env`               | `map(string)`                                      | `{}`    | Env names as keys; no empty value; no newline or `#` in a value (Dokploy cuts a value at its first `#`); not `APP_NAME`, `COMPOSE_PROJECT_NAME` or `DOCKER_CONFIG`, nor, with `postgres_password`, `POSTGRES_PASSWORD`. |
| `postgres_password` | `bool`                                             | `false` | `true` when the compose runs a Postgres: the module makes its password.                                                                                                                                                 |
| `registry`          | `object({ username = string, password = string })` | `null`  | `password` is not empty.                                                                                                                                                                                                |

The input `database = { role = … }` became `postgres_password = true`, and the module writes no `CONNECTION_STRING`: each service of the compose builds its URL from `POSTGRES_PASSWORD`. Do not only follow the errors of OpenTofu: no plan reports a service that took `CONNECTION_STRING` from `env_file: .env`. The plan passes, and the deploy starts that service with no `CONNECTION_STRING`. Give it the URL under `environment` too, and check with `docker compose config`, which must show `CONNECTION_STRING` in each service that reads it.

## Outputs

| Output       | Type     | Value                                                                      |
| ------------ | -------- | -------------------------------------------------------------------------- |
| `compose_id` | `string` | The Dokploy compose ID, for `compose.deploy` in the release job of a host. |

## The compose

The compose is the host's file: the root `compose.yml` of the workspace, whose services `COMPOSE_PROFILES` turns on ([ADR 0043](../../docs/adr/0043-one-compose-file-is-the-stack-of-a-workspace-and-an-environment-is-a-configuration-of-it.md)). It meets this contract:

- The service of the app reads its keys from `.env`, which Dokploy writes next to the compose.
- With `postgres_password`, the Postgres service takes `${POSTGRES_PASSWORD}`, and each service that connects to it has a URL in its `environment`, `postgresql://<user>:${POSTGRES_PASSWORD}@<service>:5432/<database>`.
- Each `${NAME}` with no default is a key of `env`, `POSTGRES_PASSWORD` with `postgres_password`, or `APP_NAME`, `COMPOSE_PROJECT_NAME` or `DOCKER_CONFIG`, which Dokploy writes. A plan refuses any other name. A literal dollar sign is `$$`.

## The env

The env is the keys of `env` in sorted order, then, with `postgres_password`, `POSTGRES_PASSWORD`, each line ending with a newline. With no line, it is `null`.

## Lifecycle

`prevent_destroy` is on the project, the environment, the compose and the Postgres password. The environment ignores changes to its `name` and `description`, because the module adopts the one that Dokploy creates.

## Test it

`npx nx run nx:test` copies the module to a temporary folder and runs `tofu fmt -check`, `tofu init`, `tofu validate` and `tofu test` there; it skips when `tofu` is not on the PATH. The tests in `tests/` run `command = plan` with `mock_provider`, because an apply run cannot clean up the `prevent_destroy` resources. To run them by hand, run the same commands in a copy, so that `tofu init` writes nothing here.

## Who moves onto it

| Host                        | Stack                                                      | Status                                                                                              |
| --------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| meddit                      | `infra/`: Postgres, GHCR registry, sslip.io; its log stack | On it, with two calls: `stack` since meddit 9ebba20 (#4733), and `logs_dokploy`.                    |
| nx-cache                    | `infra/`: remotecache, sslip.io, no Postgres               | On it from the start (nx-cache 13b243d).                                                            |
| whatisgoingon               | `infra/`: DNS record in the root, no env                   | Planned (#4733 step 3): 3 `moved` blocks; `imports.tf` goes; the lock file gets `hashicorp/random`. |
| text2sql v2                 | `apps/v2/terraform`: Postgres, prefixed keys               | Can move later with its own keys in `env`. Not planned.                                             |
| text2sql authx, diagnostics | Their own modules and shapes                               | Stay out.                                                                                           |
| tokenshare                  | `infra/`: broker, NATS, broker-init, data volume, sslip.io | On it from the start: @zukhruf/nx:dokploy wrote the call (tokenshare ce5e77a, #8333).               |

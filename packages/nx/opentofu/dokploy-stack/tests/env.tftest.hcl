# Plan runs only: an apply run cannot destroy the prevent_destroy resources in
# its cleanup, and leaves errored_test.tfstate while it passes (ADR 0015).
mock_provider "dokploy" {
  mock_resource "dokploy_compose" {
    defaults = {
      id = "compose-1"
    }
  }
}

mock_provider "random" {
  mock_resource "random_password" {
    defaults = {
      result = "s3cret"
    }
  }
}

variables {
  name         = "acme"
  description  = "acme at acme.example.com - managed by OpenTofu"
  app          = "backend"
  compose_file = "services:\n  backend:\n    image: ghcr.io/acme/acme-backend:latest\n"
}

run "the_env_is_the_host_keys_in_sorted_order_with_a_newline_after_each" {
  command = plan

  variables {
    env = {
      PUBLIC_HOST = "acme.example.com"
      MAIL_FROM   = "onboarding@resend.dev"
      A_KEY       = "a value with = and spaces"
    }
  }

  assert {
    condition     = dokploy_compose.this.env == "A_KEY=a value with = and spaces\nMAIL_FROM=onboarding@resend.dev\nPUBLIC_HOST=acme.example.com\n"
    error_message = "The env is not the host's keys in sorted order, each line ending with a newline."
  }
}

run "the_env_is_null_with_no_key" {
  command = plan

  assert {
    condition     = dokploy_compose.this.env == null
    error_message = "The env is not null with no key."
  }
}

run "postgres_password_adds_one_line_after_the_host_keys" {
  command = plan

  variables {
    env               = { PUBLIC_HOST = "acme.example.com", Z_KEY = "last" }
    postgres_password = true
  }

  assert {
    condition     = dokploy_compose.this.env == "PUBLIC_HOST=acme.example.com\nZ_KEY=last\nPOSTGRES_PASSWORD=s3cret\n"
    error_message = "The env is not the host's keys, then POSTGRES_PASSWORD."
  }

  assert {
    condition     = length(random_password.postgres) == 1 && random_password.postgres[0].length == 32 && random_password.postgres[0].special == false
    error_message = "The Postgres password is not 32 characters without special characters."
  }
}

run "a_key_that_dokploy_writes_is_refused" {
  command = plan

  variables {
    env = { APP_NAME = "acme" }
  }

  expect_failures = [var.env]
}

run "a_password_of_the_host_is_refused_with_postgres_password" {
  command = plan

  variables {
    env               = { POSTGRES_PASSWORD = "elsewhere" }
    postgres_password = true
  }

  expect_failures = [var.env]
}

run "a_password_of_the_host_is_its_own_key_without_postgres_password" {
  command = plan

  variables {
    env = { POSTGRES_PASSWORD = "elsewhere" }
  }

  assert {
    condition     = dokploy_compose.this.env == "POSTGRES_PASSWORD=elsewhere\n"
    error_message = "A host's POSTGRES_PASSWORD without postgres_password is not its own key."
  }
}

run "an_empty_value_is_refused" {
  command = plan

  variables {
    env = { MAIL_FROM = "" }
  }

  expect_failures = [var.env]
}

run "a_value_with_a_newline_is_refused" {
  command = plan

  variables {
    env = { MAIL_FROM = "a\nINJECTED=1" }
  }

  expect_failures = [var.env]
}

run "a_value_with_a_hash_is_refused" {
  command = plan

  variables {
    env = { CLICKHOUSE_CONFIG_XML = "<clickhouse><!-- 26.1 (#6033) --></clickhouse>" }
  }

  expect_failures = [var.env]
}

run "a_key_that_is_not_an_env_name_is_refused" {
  command = plan

  variables {
    env = { "MAIL-FROM" = "onboarding@resend.dev" }
  }

  expect_failures = [var.env]
}

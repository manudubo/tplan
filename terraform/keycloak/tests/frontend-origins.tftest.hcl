# HOST-FE-01: the frontend served by the kit at https://<host>/ next to GitHub Pages.
#
# The realm must register EXACT redirect URIs for every login page on BOTH sites during the move
# (each with its own base path: / and /tplan/), plus post-logout URIs and web origins,
# and nothing wider. Offline against a mocked provider, like guards.tftest.hcl:
#
#   terraform -chdir=terraform/keycloak test

mock_provider "keycloak" {}

variables {
  profile                     = "production"
  kc_url                      = "http://127.0.0.1:28081/auth"
  kc_admin_pass               = "not-a-real-password"
  ssl_required                = "all"
  webauthn_rp_id              = "legion-server.tailad4a36.ts.net"
  smtp_host                   = "smtp.gmail.com"
  smtp_from                   = "owner@gmail.com"
  smtp_port                   = 587
  smtp_starttls               = true
  smtp_user                   = "owner@gmail.com"
  smtp_password               = "not-a-real-app-password"
  kc_tls_insecure_skip_verify = false
}

# What the kit generates with FRONTEND_MODE=selfhost: the server is primary (base /), Pages stays
# registered as an extra until the owner retires it.
run "selfhost_primary_with_pages_extra_registers_every_page_on_both_origins" {
  command = plan
  variables {
    app_origins    = ["https://legion-server.tailad4a36.ts.net"]
    app_base_path  = "/"
    extra_app_urls = ["https://manudubo.github.io/tplan/"]
  }

  assert {
    condition = alltrue([
      for p in ["dashboard.html", "profile.html", "index.html", "silent-check-sso.html", "trip.html", "trip-edit.html"] :
      contains(tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris), "https://legion-server.tailad4a36.ts.net/${p}")
    ])
    error_message = "every login page must be registered at the server origin with base /"
  }
  assert {
    condition = alltrue([
      for p in ["dashboard.html", "profile.html", "index.html", "silent-check-sso.html", "trip.html", "trip-edit.html"] :
      contains(tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris), "https://manudubo.github.io/tplan/${p}")
    ])
    error_message = "every login page must stay registered on Pages with its own base path"
  }
  assert {
    condition     = length(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris) == 12
    error_message = "exactly 6 pages x 2 sites, nothing else"
  }
  assert {
    condition = alltrue([
      for u in tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris) : !can(regex("\\*", u))
    ])
    error_message = "no wildcard redirect URI, ever"
  }
  assert {
    condition = toset(tolist(keycloak_openid_client.japan_trip_frontend.valid_post_logout_redirect_uris)) == toset([
      "https://legion-server.tailad4a36.ts.net/index.html",
      "https://legion-server.tailad4a36.ts.net/",
      "https://manudubo.github.io/tplan/index.html",
      "https://manudubo.github.io/",
    ])
    error_message = "post-logout URIs: index and the origin root of each site"
  }
  assert {
    condition     = toset(tolist(keycloak_openid_client.japan_trip_frontend.web_origins)) == toset(["https://legion-server.tailad4a36.ts.net", "https://manudubo.github.io"])
    error_message = "web origins are the two exact origins"
  }
  assert {
    condition     = keycloak_openid_client.japan_trip_frontend.root_url == "https://legion-server.tailad4a36.ts.net/" && keycloak_openid_client.japan_trip_frontend.base_url == "https://legion-server.tailad4a36.ts.net/"
    error_message = "Keycloak's 'Back to application' link follows the primary (the server) after the move"
  }
}

# Before the flip: Pages is primary, the server is the extra (so it can be tested first).
run "pages_primary_with_server_extra" {
  command = plan
  variables {
    extra_app_urls = ["https://legion-server.tailad4a36.ts.net"]
  }

  assert {
    condition = alltrue([
      for p in ["dashboard.html", "profile.html", "index.html", "silent-check-sso.html", "trip.html", "trip-edit.html"] : alltrue([
        contains(tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris), "https://manudubo.github.io/tplan/${p}"),
        contains(tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris), "https://legion-server.tailad4a36.ts.net/${p}"),
      ])
    ])
    error_message = "both sites register every page (an extra without a path is served at /)"
  }
  assert {
    condition     = keycloak_openid_client.japan_trip_frontend.base_url == "https://manudubo.github.io/tplan/"
    error_message = "the primary stays Pages until the flip"
  }
}

run "no_extras_changes_nothing" {
  command = plan

  assert {
    condition     = length(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris) == 6
    error_message = "without extra_app_urls only the primary site is registered (today's behaviour)"
  }
}

run "extra_with_a_port_keeps_it_in_the_origin" {
  command = plan
  variables {
    extra_app_urls = ["https://box.example.org:8443/"]
  }

  assert {
    condition     = contains(tolist(keycloak_openid_client.japan_trip_frontend.web_origins), "https://box.example.org:8443")
    error_message = "the port is part of the origin"
  }
  assert {
    condition     = contains(tolist(keycloak_openid_client.japan_trip_frontend.valid_redirect_uris), "https://box.example.org:8443/dashboard.html")
    error_message = "redirect URI at base /"
  }
}

run "extra_wildcard_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://*.example.org/"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_wildcard_path_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://box.example.org/*"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_plain_http_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["http://box.example.org/"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_path_without_trailing_slash_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://box.example.org/app"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_with_query_or_fragment_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://box.example.org/?x=1"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_with_upper_case_host_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://Box.Example.org/"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_with_dot_dot_segment_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://box.example.org/a/../b/"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_with_credentials_is_refused" {
  command = plan
  variables {
    extra_app_urls = ["https://user:pw@box.example.org/"]
  }
  expect_failures = [var.extra_app_urls]
}

run "extra_loopback_fails_the_production_plan" {
  command = plan
  variables {
    extra_app_urls = ["https://127.0.0.1/"]
  }
  expect_failures = [keycloak_openid_client.japan_trip_frontend]
}

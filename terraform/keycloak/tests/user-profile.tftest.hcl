# KC-UP-01: the realm user profile declares avatar_url, preferences and (opt-in) locale, with permissions,
# validators and en/es labels. The default must stay the four attributes the realm has today and no
# unmanaged-attribute policy. What a mock cannot prove (registration form and account console rendering)
# is listed in user-profile.tf and docs/SELF-HOSTING.md "User profile".
#
#   terraform -chdir=terraform/keycloak test -filter=tests/user-profile.tftest.hcl

mock_provider "keycloak" {}

variables {
  profile        = "production"
  kc_url         = "http://127.0.0.1:28081/auth"
  kc_admin_pass  = "not-a-real-password"
  ssl_required   = "all"
  webauthn_rp_id = "box.tail1234.ts.net"
  smtp_host      = "smtp.gmail.com"
  smtp_from      = "owner@gmail.com"
  smtp_port      = 587
  smtp_starttls  = true
  smtp_user      = "owner@gmail.com"
  smtp_password  = "not-a-real-app-password"
}

run "default_is_the_four_attributes_and_no_localization" {
  command = plan

  assert {
    condition     = [for a in keycloak_realm_user_profile.japan_trip.attribute : a.name] == ["username", "email", "firstName", "lastName"]
    error_message = "Without opt-in the profile declares exactly username, email, firstName, lastName (unchanged)."
  }
  assert {
    condition     = one([for a in keycloak_realm_user_profile.japan_trip.attribute : a.annotations if a.name == "email"]) == tomap({ inputType = "html5-email" })
    error_message = "K-01: the e-mail attribute is drawn as an HTML5 e-mail field on the sign-up form."
  }
  assert {
    condition     = alltrue([for a in keycloak_realm_user_profile.japan_trip.attribute : a.required_for_roles == null || length(a.required_for_roles) == 0 if contains(["firstName", "lastName"], a.name)])
    error_message = "K-01: first and last name stay optional (the login theme folds them on the sign-up form)."
  }
  assert {
    condition     = keycloak_realm_user_profile.japan_trip.unmanaged_attribute_policy == null
    error_message = "The unmanaged attribute policy stays unset (disabled) by default."
  }
  assert {
    condition     = length(keycloak_realm_localization.user_profile_labels) == 0
    error_message = "No realm localization is created unless the attributes are declared."
  }
}

run "admin_edit_declares_the_attributes_read_only_for_the_user" {
  command = plan
  variables {
    user_profile_extra_attributes = "admin_edit"
  }

  assert {
    condition     = [for a in keycloak_realm_user_profile.japan_trip.attribute : a.name] == ["username", "email", "firstName", "lastName", "avatar_url", "preferences"]
    error_message = "avatar_url and preferences are appended after the existing four."
  }
  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      (a.permissions[0].view == toset(["admin", "user"]) && a.permissions[0].edit == toset(["admin"]))
      if contains(["avatar_url", "preferences"], a.name)
    ])
    error_message = "admin_edit: the user may view, only the admin may edit (no new input on registration or in the account console)."
  }
}

run "user_edit_lets_the_user_view_and_edit" {
  command = plan
  variables {
    user_profile_extra_attributes = "user_edit"
  }

  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      (a.permissions[0].view == toset(["admin", "user"]) && a.permissions[0].edit == toset(["admin", "user"]))
      if contains(["avatar_url", "preferences"], a.name)
    ])
    error_message = "user_edit: user and admin view and edit."
  }
}

run "validators_bound_the_values" {
  command = plan
  variables {
    user_profile_extra_attributes = "admin_edit"
  }

  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      length([for v in a.validator : v if v.name == "length" && lookup(v.config, "max", "") == "2048"]) == 1
      if contains(["avatar_url", "preferences"], a.name)
    ])
    error_message = "Both attributes carry a 2048-character length validator."
  }
  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      length([for v in a.validator : v if v.name == "uri" && lookup(v.config, "allowedSchemes", "") == jsonencode(["https"])]) == 1
      if a.name == "avatar_url"
    ])
    error_message = "avatar_url must be an https URI."
  }
}

run "labels_exist_in_english_and_spanish_for_every_display_name" {
  command = plan
  variables {
    user_profile_extra_attributes = "admin_edit"
    user_profile_declare_locale   = true
  }

  assert {
    condition     = toset(keys(keycloak_realm_localization.user_profile_labels)) == toset(["en", "es"])
    error_message = "One localization per supported locale (en, es)."
  }
  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      alltrue([for l in ["en", "es"] : contains(keys(keycloak_realm_localization.user_profile_labels[l].texts), trimsuffix(trimprefix(a.display_name, "$${"), "}"))])
      if contains(["avatar_url", "preferences", "locale"], a.name)
    ])
    error_message = "Every declared display name resolves to a key present in both en and es."
  }
}

run "locale_is_declared_only_on_request" {
  command = plan
  variables {
    user_profile_declare_locale = true
  }

  assert {
    condition     = [for a in keycloak_realm_user_profile.japan_trip.attribute : a.name] == ["username", "email", "firstName", "lastName", "locale"]
    error_message = "user_profile_declare_locale adds only locale."
  }
  assert {
    condition = alltrue([
      for a in keycloak_realm_user_profile.japan_trip.attribute :
      (a.permissions[0].view == toset(["admin", "user"]) && a.permissions[0].edit == toset(["admin", "user"]) && length([for v in a.validator : v if lookup(v.config, "options", "") == jsonencode(["en", "es"])]) == 1)
      if a.name == "locale"
    ])
    error_message = "locale: user and admin view and edit, values limited to the realm's supported locales."
  }
}

run "supported_locales_match_the_validator" {
  command = plan

  assert {
    condition     = keycloak_realm.japan_trip.internationalization[0].supported_locales == toset(["en", "es"])
    error_message = "The locale validator and the labels assume the realm supports exactly en and es."
  }
}

run "unmanaged_policy_is_explicit_and_validated" {
  command = plan
  variables {
    unmanaged_attribute_policy = "ADMIN_VIEW"
  }

  assert {
    condition     = keycloak_realm_user_profile.japan_trip.unmanaged_attribute_policy == "ADMIN_VIEW"
    error_message = "unmanaged_attribute_policy reaches the profile."
  }
}

run "unknown_unmanaged_policy_fails" {
  command = plan
  variables {
    unmanaged_attribute_policy = "EVERYONE"
  }
  expect_failures = [var.unmanaged_attribute_policy]
}

run "unknown_extra_attributes_mode_fails" {
  command = plan
  variables {
    user_profile_extra_attributes = "yes"
  }
  expect_failures = [var.user_profile_extra_attributes]
}

run "the_profile_mappers_read_the_declared_attributes" {
  command = plan
  variables {
    user_profile_extra_attributes = "admin_edit"
  }

  assert {
    condition = alltrue([
      contains([for a in keycloak_realm_user_profile.japan_trip.attribute : a.name], keycloak_openid_user_attribute_protocol_mapper.avatar_url.user_attribute),
      contains([for a in keycloak_realm_user_profile.japan_trip.attribute : a.name], keycloak_openid_user_attribute_protocol_mapper.preferences.user_attribute),
    ])
    error_message = "Every user attribute a profile mapper reads is declared in the profile."
  }
}

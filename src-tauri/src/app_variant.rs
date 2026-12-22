//! Settings built into a variant of the app, such as the tester build for the
//! public preview fort (`WORKFORT_VARIANT`, `variants/<name>.json`, `build.rs`;
//! see `docs/android-tester-build.md`). The normal build has none.

use scope_core::domain::TrackedService;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AppVariant {
    /// The only fort this build signs in to.
    pub fort_url: Option<String>,
    /// The only services this build shows, by name; `None` shows all of them.
    pub apps: Option<Vec<String>>,
}

impl AppVariant {
    /// The variant this binary was built as.
    pub fn built_in() -> Self {
        Self::parse(
            option_env!("WORKFORT_VARIANT_FORT_URL"),
            option_env!("WORKFORT_VARIANT_APPS"),
        )
    }

    fn parse(fort_url: Option<&str>, apps: Option<&str>) -> Self {
        Self {
            fort_url: fort_url.map(str::to_string),
            apps: apps.map(|apps| apps.split(',').map(str::to_string).collect()),
        }
    }

    /// The fort address to sign in to: the built-in one, else `requested`.
    pub fn fort_url_or(&self, requested: String) -> String {
        self.fort_url.clone().unwrap_or(requested)
    }

    /// Drops the services this build doesn't show.
    pub fn filter_services(&self, mut services: Vec<TrackedService>) -> Vec<TrackedService> {
        if let Some(apps) = &self.apps {
            services.retain(|s| apps.contains(&s.name));
        }
        services
    }
}

#[cfg(test)]
mod tests;

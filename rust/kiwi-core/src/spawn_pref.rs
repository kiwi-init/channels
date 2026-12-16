//! Port of `chosenPref` in src/cli/commands/spawn.ts: which harness, model and effort a spawned
//! agent starts with, from the role's preference and the flags given. Pure.
//!
//! JavaScript truthiness is kept: an empty string or a zero counts as absent.

use crate::roles::{RoleModel, RolePref, pref_for};
use crate::serde_util::OMap;
use crate::spawn_harnesses::{is_spawn_harness, spawn_harness_words};

/// The flags `kiwi spawn` was given (`--harness`, `--model`, `--effort`).
#[derive(Clone, Debug, Default)]
pub struct Given {
    pub harness: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

/// JavaScript truthiness for an optional string: present and not empty.
fn truthy(s: Option<&str>) -> bool {
    s.is_some_and(|s| !s.is_empty())
}

/// `chosenPref(roles, role, given)`. `Err` is the refusal text, as the TypeScript returns it.
pub fn chosen_pref(
    roles: &OMap<String, RolePref>,
    role: Option<&str>,
    given: &Given,
) -> Result<RolePref, String> {
    if let Some(h) = &given.harness {
        if !is_spawn_harness(h) {
            return Err(format!(
                "--harness takes {}, not {h}",
                spawn_harness_words()
            ));
        }
    }
    let set = pref_for(roles, role);
    let base_harness = match (truthy(given.harness.as_deref()), set) {
        (true, _) => given.harness.clone().unwrap_or_default(),
        (false, Some(s)) => s.model.harness.clone(),
        (false, None) => "claude".to_string(),
    };
    let given_harness = truthy(given.harness.as_deref());
    // `given.model ?? (given.harness ? undefined : base.model)`, then dropped when empty.
    let model = match &given.model {
        Some(m) => Some(m.clone()),
        None if given_harness => None,
        None => set.and_then(|s| s.model.model.clone()),
    }
    .filter(|m| !m.is_empty());
    let effort = match &given.effort {
        Some(e) => Some(e.clone()),
        None if given_harness => None,
        None => set.and_then(|s| s.model.effort.clone()),
    }
    .filter(|e| !e.is_empty());
    let needs = set.and_then(|s| s.needs.clone()).filter(|n| !n.is_empty());
    let pref = RolePref {
        model: RoleModel {
            harness: base_harness,
            model,
            effort,
            priority: None,
            max: None,
        },
        needs: needs.clone(),
        more: None,
    };
    let Some(set) = set else {
        return Ok(pref);
    };
    if given_harness || truthy(given.model.as_deref()) || truthy(given.effort.as_deref()) {
        return Ok(pref);
    }
    // The role's priority, max and extra models ride along when no flag picked one.
    let priority = set.model.priority.filter(|p| *p != 0);
    let max = set.model.max.filter(|m| *m != 0);
    let more = set.more.clone().filter(|m| !m.is_empty());
    Ok(RolePref {
        model: RoleModel {
            priority,
            max,
            ..pref.model
        },
        needs,
        more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::roles::roles_of;
    use crate::schedules::FactLike;
    use indexmap::IndexMap;

    struct F(String);
    impl FactLike for F {
        fn value(&self) -> &str {
            &self.0
        }
    }

    /// The roles `rolesOf` builds from `role.*` facts.
    fn roles(kv: &[(&str, &str)]) -> OMap<String, RolePref> {
        let facts: IndexMap<String, F> = kv
            .iter()
            .map(|(k, v)| ((*k).to_owned(), F((*v).to_owned())))
            .collect();
        roles_of(&facts)
    }

    fn pref(harness: &str) -> RolePref {
        RolePref {
            model: RoleModel {
                harness: harness.to_string(),
                model: None,
                effort: None,
                priority: None,
                max: None,
            },
            needs: None,
            more: None,
        }
    }

    fn given(harness: Option<&str>, model: Option<&str>, effort: Option<&str>) -> Given {
        Given {
            harness: harness.map(str::to_string),
            model: model.map(str::to_string),
            effort: effort.map(str::to_string),
        }
    }

    fn standard() -> OMap<String, RolePref> {
        roles(&[
            ("role.default", "claude"),
            ("role.reviewer", "codex gpt-6 high"),
            ("role.researcher", "gemini gemini-3-pro"),
        ])
    }

    /// Test: "the role's preference, else the default, else Claude Code".
    #[test]
    fn the_role_else_the_default_else_claude() {
        let r = standard();
        assert_eq!(
            chosen_pref(&r, Some("reviewer"), &given(None, None, None)).unwrap(),
            RolePref {
                model: RoleModel {
                    harness: "codex".into(),
                    model: Some("gpt-6".into()),
                    effort: Some("high".into()),
                    priority: None,
                    max: None,
                },
                needs: None,
                more: None,
            }
        );
        assert_eq!(
            chosen_pref(&r, Some("designer"), &given(None, None, None)).unwrap(),
            pref("claude")
        );
        assert_eq!(
            chosen_pref(&OMap::new(), None, &given(None, None, None)).unwrap(),
            pref("claude")
        );
    }

    /// Test: "flags win, and a new harness drops the role's model and effort".
    #[test]
    fn flags_win_and_a_new_harness_drops_the_role_model() {
        let r = standard();
        let got =
            chosen_pref(&r, Some("reviewer"), &given(None, Some("gpt-6-mini"), None)).unwrap();
        assert_eq!(got.model.harness, "codex");
        assert_eq!(got.model.model.as_deref(), Some("gpt-6-mini"));
        assert_eq!(got.model.effort.as_deref(), Some("high"));
        assert_eq!(
            chosen_pref(&r, Some("reviewer"), &given(Some("claude"), None, None)).unwrap(),
            pref("claude")
        );
    }

    /// Test: "a harness kiwi can't start is refused, and a role set to one falls back to the default".
    #[test]
    fn an_unknown_harness_is_refused_and_a_role_on_one_falls_back() {
        let r = standard();
        let err = chosen_pref(&r, None, &given(Some("zcode"), None, None)).unwrap_err();
        assert!(err.contains("claude, codex, agy, opencode, kimi, grok, cursor, mimo, pi, mcode"));
        let err = chosen_pref(&r, None, &given(Some("gemini"), None, None)).unwrap_err();
        assert!(err.contains("not gemini"));
        assert_eq!(
            chosen_pref(&r, Some("researcher"), &given(None, None, None)).unwrap(),
            pref("claude")
        );
    }

    /// Test: "the role's models ride along unless a flag picks one" (multi-model role).
    #[test]
    fn the_roles_models_ride_along_unless_a_flag_picks_one() {
        let r = roles(&[(
            "role.coder",
            "claude opus | codex gpt-6 | claude sonnet p=2",
        )]);
        let got = chosen_pref(&r, Some("coder"), &given(None, None, None)).unwrap();
        assert_eq!(got.model.harness, "claude");
        assert_eq!(got.model.model.as_deref(), Some("opus"));
        assert_eq!(got.more.as_ref().map(Vec::len), Some(2));
        let got = chosen_pref(&r, Some("coder"), &given(None, Some("haiku"), None)).unwrap();
        let mut want = pref("claude");
        want.model.model = Some("haiku".into());
        assert_eq!(got, want);
    }
}

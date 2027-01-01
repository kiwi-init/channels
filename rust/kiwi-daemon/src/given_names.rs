use kiwi_core::handles::free_handle;
use std::collections::HashSet;
use std::sync::{Mutex, PoisonError};

#[derive(Default)]
pub(crate) struct GivenNames(Mutex<HashSet<String>>);

impl GivenNames {
    pub(crate) fn note(&self, name: &str) {
        let mut given = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        given.insert(name.to_string());
    }

    pub(crate) fn pick(
        &self,
        mut taken: Vec<String>,
        pick: &mut dyn FnMut(usize) -> usize,
    ) -> String {
        let mut given = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        taken.extend(given.iter().cloned());
        let name = free_handle(&taken, pick);
        given.insert(name.clone());
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_just_given_out_is_not_picked_again() {
        let names = GivenNames::default();
        let first = || {
            let mut picks = [0, 0, 1, 1].into_iter();
            move |_: usize| picks.next().unwrap_or(2)
        };
        assert_eq!(names.pick(vec![], &mut first()), "gentle-otter");
        assert_eq!(names.pick(vec![], &mut first()), "brave-heron");
        let other = GivenNames::default();
        other.note("Gentle-Otter");
        assert_eq!(other.pick(vec![], &mut first()), "brave-heron");
    }
}

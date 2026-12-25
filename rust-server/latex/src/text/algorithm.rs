//! Algorithms come with the next part.

use super::*;

impl Parser<'_> {
    pub(super) fn algorithm_command(&mut self, _n: &str, _f: &mut Flow) -> bool {
        false
    }
}

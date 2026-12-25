//! Figures and tables come with a later part.

use super::{At, Writer};
use crate::table::Table;
use crate::text::{Blk, FloatKind, Inl};

impl Writer<'_> {
    pub(super) fn float(&mut self, _: FloatKind, _: &[Blk], _: Option<&[Inl]>, _: usize, _: bool, _: At) -> String {
        String::new()
    }

    pub(super) fn arrange(&mut self, _: &[Blk]) -> String {
        String::new()
    }

    pub(super) fn table(&mut self, _: &Table) -> String {
        String::new()
    }
}

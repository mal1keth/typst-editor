//! Figures and tables come with a later part.

use super::{At, Writer};
use crate::table::Table;
use crate::text::{Blk, FloatKind, Inl};

impl Writer<'_> {
    pub(super) fn float(&mut self, _: FloatKind, _: &[Blk], _: Option<&[Inl]>, _: usize, _: bool, _: At) -> String {
        String::new()
    }

    pub(super) fn arrange(&mut self, v: &[Blk]) -> String {
        let mut out = Vec::new();
        for b in v {
            if let Blk::Part { body, caption, .. } = b {
                out.push(self.blocks(body, At::default()));
                out.extend(caption.as_ref().map(|c| self.inlines(c, At::default())));
            } else if let Blk::Mini { body, .. } = b {
                out.push(self.blocks(body, At::default()));
            }
        }
        format!("[\n{}\n]", out.join("\n\n"))
    }

    pub(super) fn table(&mut self, _: &Table) -> String {
        String::new()
    }
}

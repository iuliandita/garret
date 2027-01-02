// Telling whether anything in a book changed, without knowing what each table
// means.
use super::{Result, Store};
use rusqlite::types::ValueRef;
use sha2::{Digest, Sha256};

impl Store {
    /// A digest of every row in the book but the ones `skip` names, by table
    /// and, for `meta`, by key. Row order does not matter; an empty table
    /// counts as no table, so a schema upgrade alone changes nothing.
    pub fn contents_digest(&self, skip: impl Fn(&str, Option<&str>) -> bool) -> Result<String> {
        let view = self.read_view()?;
        let tables = view
            .prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut digests: Vec<[u8; 32]> = Vec::new();
        for table in tables.iter().filter(|table| !skip(table, None)) {
            let mut statement = view.prepare(&format!("SELECT * FROM \"{}\"", table.replace('"', "\"\"")))?;
            let columns = statement.column_count();
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                if table == "meta" && skip(table, Some(&row.get::<_, String>("key")?)) {
                    continue;
                }
                let mut hash = Sha256::new();
                let mut add = |kind: u8, bytes: &[u8]| {
                    hash.update([kind]);
                    hash.update((bytes.len() as u64).to_le_bytes());
                    hash.update(bytes);
                };
                add(0, table.as_bytes());
                for column in 0..columns {
                    match row.get_ref(column)? {
                        ValueRef::Null => add(1, &[]),
                        ValueRef::Integer(n) => add(2, &n.to_le_bytes()),
                        ValueRef::Real(n) => add(3, &n.to_le_bytes()),
                        ValueRef::Text(text) => add(4, text),
                        ValueRef::Blob(blob) => add(5, blob),
                    }
                }
                digests.push(hash.finalize().into());
            }
        }
        digests.sort_unstable();
        Ok(crate::hex::encode(Sha256::digest(digests.concat())))
    }
}

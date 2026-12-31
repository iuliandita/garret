/// Lowercase hex, the form every stored and exchanged hash uses.
pub(crate) fn encode(bytes: impl AsRef<[u8]>) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    bytes
        .as_ref()
        .iter()
        .flat_map(|byte| [DIGITS[usize::from(byte >> 4)], DIGITS[usize::from(byte & 15)]])
        .map(char::from)
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn hashes_keep_leading_zeros_and_lowercase() {
        assert_eq!(super::encode([0x00, 0x0a, 0xf0, 0xff]), "000af0ff");
    }
}

pub const NAME_KEY: &str = "project_name";
pub const DAY_BASELINE_KEY: &str = "day_baseline";
pub const PIN_KEY: &str = "identity.pin";
pub const PRESET_KEY: &str = "project.preset";
pub const PROJECT_PRESETS: &[&str] = &["novel", "short", "nonfiction", "collection"];
/// The finer type beside the preset, which stays what every earlier build and
/// the phone know the book by.
pub const TYPE_KEY: &str = "project.type";
/// Every type with the preset it is stored under.
pub const PROJECT_TYPES: &[(&str, &str)] = &[
    ("novel", "novel"), ("novella", "novel"), ("novelette", "short"), ("story", "short"), ("short", "short"),
    ("collection", "collection"), ("nonfiction", "nonfiction"), ("essay", "nonfiction"),
];
pub const IMPORT_LOSSES_KEY: &str = "import.losses";

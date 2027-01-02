use super::*;
use crate::publication_plan::{Asset, Plan};
use serde_json::json;
use std::collections::HashMap;

struct Fixture {
    root: tempfile::TempDir,
    db: PathBuf,
    store: store::Store,
    stories: Vec<String>,
    scenes: Vec<String>,
    assets: Vec<store::figure_assets::FigureAsset>,
}

fn fixture() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("book.db");
    let store = store::Store::open(&db).unwrap();
    store.set_meta("project.preset", "collection").unwrap();
    store::figure_assets::test_support::install(&store);
    let mut stories = Vec::new();
    let mut scenes = Vec::new();
    let mut assets = Vec::new();
    let source = root.path().join("picked.png");
    std::fs::write(&source, crate::figures::tests::PNG).unwrap();
    for index in 0..2 {
        if index == 1 {
            std::fs::write(&source, include_bytes!("../../../fixtures/two-halves.jpg")).unwrap();
        }
        let story = store
            .item_create(None, "chapter", &format!("Story {index}"))
            .unwrap();
        let chapter = store
            .item_create(Some(&story.id), "chapter", "Section")
            .unwrap();
        let scene = store
            .item_create(Some(&chapter.id), "scene", "Scene")
            .unwrap();
        let asset = crate::figures::test_support::import(&db, &store, &source);
        let body = json!({"type":"doc","content":[
            {"type":"paragraph","content":[{"type":"text","text":"A literal [^1] & 😀"},
                {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000001","fmt":"text","body":format!("note {index}\nsecond <line>")}},
                {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000003","fmt":"text","body":format!("additional {index}")}}]},
            {"type":"figure","attrs":{"id":"0199ed16-8c00-7000-8000-000000000002","asset_id":asset.id,"width":if index == 0 {"page"} else {"half"},"caption":format!("caption {index} & <text>\nPhoto: N"),"alt":"A \"quoted\" <view> & sky"}},
            {"type":"scene_break"}
        ]}).to_string();
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute(
            "UPDATE doc SET body=?1 WHERE item_id=?2",
            rusqlite::params![body, scene.id],
        )
        .unwrap();
        if index == 0 {
            let second = store
                .item_create(Some(&story.id), "chapter", "Second section")
                .unwrap();
            let later = store
                .item_create(Some(&second.id), "scene", "Later")
                .unwrap();
            conn.execute(
                "UPDATE doc SET body=?1 WHERE item_id=?2",
                rusqlite::params![body, later.id],
            )
            .unwrap();
            let retained = store
                .item_create(Some(&second.id), "scene", "Retained")
                .unwrap();
            conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![
                r#"{"type":"doc","content":[{"type":"paragraph","attrs":{},"content":[{"type":"text","text":"Mixed legacy prose"}]}]}"#, retained.id]).unwrap();
        }
        stories.push(story.id);
        scenes.push(scene.id);
        assets.push(asset);
    }
    Fixture {
        root,
        db,
        store,
        stories,
        scenes,
        assets,
    }
}

fn book_of<'a>(name: &'a str, walk: &'a Walked) -> crate::export::Book<'a> {
    crate::export::Book {
        publication: None,
        single_scene: walk.single_scene,
        name,
        contents_title: "Contents",
        front: &walk.front,
        chapters: &walk.chapters,
        back: &walk.back,
    }
}

fn plan_of(
    fixture: &Fixture,
    book: &crate::export::Book,
    bodies: &HashMap<String, String>,
    scopes: crate::publication_plan::Scopes,
) -> Result<Plan, String> {
    Plan::from_store(book, bodies, scopes, &fixture.store, &fixture.db)
}

fn with_plan<T>(
    fixture: &Fixture,
    story: Option<&str>,
    f: impl FnOnce(&crate::export::Book, &Walked, &Plan) -> T,
) -> T {
    let walk = walk_scope(&fixture.store, story).unwrap();
    let book = book_of("Collected", &walk);
    let scopes = publication_scopes(&fixture.store).unwrap();
    let plan = plan_of(fixture, &book, &walk.bodies, scopes).unwrap();
    f(&book, &walk, &plan)
}

fn epub(book: &crate::export::Book, walk: &Walked, plan: &Plan) -> Vec<u8> {
    crate::epub::manuscript(&crate::epub::Epub {
        book,
        bodies: &walk.bodies,
        plan: Some(plan),
        notes_title: "Notes",
        book_id: None,
        story_id: None,
        language: "en",
        font: "serif",
        style: Default::default(),
        openings: Default::default(),
        cover: None,
        modified: "2026-10-17T00:00:00Z",
        pin: None,
    })
    .unwrap()
    .bytes
}

fn publication_package_strips_image_metadata(format: crate::export::Format) {
    use crate::publication_plan::image_metadata::tests::{assert_no_metadata, jpeg_fixture, png_fixture};
    use sha2::{Digest, Sha256};
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("book.db");
    let store = store::Store::open(&db).unwrap();
    store::figure_assets::test_support::install(&store);
    let source = root.path().join("selected.image");
    let originals = [png_fixture(), jpeg_fixture(6)];
    let mut assets = Vec::new();
    for (index, bytes) in originals.iter().enumerate() {
        std::fs::write(&source, bytes).unwrap();
        let asset = crate::figures::test_support::import(&db, &store, &source);
        let scene = store.item_create(None, "scene", &format!("Scene {index}")).unwrap();
        rusqlite::Connection::open(&db).unwrap().execute(
            "UPDATE doc SET body=?1 WHERE item_id=?2",
            rusqlite::params![crate::figures::tests::body(&asset), scene.id],
        ).unwrap();
        assets.push(asset);
    }
    for original in &originals {
        std::fs::write(&source, original).unwrap();
        let cover_name = crate::pictures::attach(&crate::pictures::dir_for(&db), &source).unwrap();
        crate::covers::set_cover(&store, "front", &cover_name).unwrap();
        {
            let (written, _, _, report, _, _) = publishing_fixture(|| render_project(
                &db, "Book", format, &crate::identity::Vault::default(), crate::strings::Strings::english(),
            )).unwrap();
            assert_eq!(report.checks.iter().find(|check| check.name == crate::identity::CHECK_ASSETS).unwrap().state,
                crate::identity::STATE_RAN);
            let media = if format == crate::export::Format::Markdown {
                let out = tempfile::tempdir().unwrap();
                crate::markdown_package::publish(&out.path().join("book.md"), &written.bytes, &written.assets).unwrap();
                written.assets.keys().map(|name| (name.clone(), std::fs::read(out.path().join(name)).unwrap())).collect::<Vec<_>>()
            } else {
                crate::epub::read_zip(&written.bytes).unwrap().into_iter().filter(|(name, _)|
                    name.starts_with("OEBPS/assets/") || name.starts_with("word/media/") ||
                    (name.starts_with("OEBPS/cover.") && !name.ends_with(".xhtml"))).collect::<Vec<_>>()
            };
            assert_eq!(media.len(), if format == crate::export::Format::Epub { 3 } else { 2 });
            for (name, bytes) in &media {
                assert_no_metadata(bytes);
                assert!(crate::pictures::inspect_original(bytes).is_ok(), "{name}");
                if !name.starts_with("OEBPS/cover.") {
                    let hash = crate::hex::encode(Sha256::digest(bytes));
                    assert!(name.contains(&hash), "{name}");
                    assert!(assets.iter().all(|asset| !name.contains(&asset.sha256)));
                }
            }
        }
        assert_eq!(std::fs::read(crate::pictures::dir_for(&db).join(cover_name)).unwrap(), *original);
    }
    if format == crate::export::Format::Epub {
        let (proof, _, _, report, _, _) = render_project(&db, "Book", crate::export::Format::Pdf,
            &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
        // The proof embeds the same sanitized copies, never the originals.
        for (asset, original) in assets.iter().zip(&originals) {
            let clean = Asset::verified(asset, original.clone()).unwrap().bytes;
            assert!(proof.text().contains(&crate::pictures::base64(&clean)));
            assert!(!proof.text().contains(&crate::pictures::base64(original)));
        }
        assert_eq!(report.checks.iter().find(|check| check.name == crate::identity::CHECK_ASSETS).unwrap().state,
            crate::identity::STATE_RAN);
    }
    for (asset, original) in assets.iter().zip(&originals) {
        assert_eq!(std::fs::read(crate::pictures::dir_for(&db).join(&asset.stored_name)).unwrap(), *original);
        crate::figures::verify_original(&crate::pictures::dir_for(&db).join(&asset.stored_name), asset).unwrap();
        let copy = Asset::verified(asset, original.clone()).unwrap();
        let served = crate::figures::archive_asset(&assets, &db, &copy.href).unwrap();
        assert_eq!(crate::figures::archive_image(&db, &served).unwrap(),
            format!("data:{};base64,{}", copy.mime, crate::pictures::base64(&copy.bytes)));
    }
}

#[test]
fn publication_epub_strips_image_metadata_and_keeps_originals() {
    publication_package_strips_image_metadata(crate::export::Format::Epub);
}

#[test]
fn publication_docx_strips_image_metadata_and_keeps_originals() {
    publication_package_strips_image_metadata(crate::export::Format::Docx);
}

#[test]
fn publication_markdown_strips_image_metadata_and_keeps_originals() {
    publication_package_strips_image_metadata(crate::export::Format::Markdown);
}

#[test]
fn publication_preflight_checks_images_only_after_sanitizing_them() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("book.db");
    let store = store::Store::open(&db).unwrap();
    let vault = crate::identity::Vault::default();
    let check = |format| preflight_of_store(&store, &db, "Book", format, &vault);
    let state = |report: &crate::identity::Preflight| report.checks.iter()
        .find(|check| check.name == crate::identity::CHECK_ASSETS).unwrap().state;
    assert_eq!(state(&check(crate::export::Format::Epub).unwrap()), crate::identity::STATE_VACUOUS);
    let source = root.path().join("cover.png");
    std::fs::write(&source, crate::publication_plan::image_metadata::tests::png_fixture()).unwrap();
    let cover = crate::pictures::attach(&crate::pictures::dir_for(&db), &source).unwrap();
    crate::covers::set_cover(&store, "front", &cover).unwrap();
    let report = check(crate::export::Format::Epub).unwrap();
    assert_eq!(state(&report), crate::identity::STATE_RAN);
    assert!(!report.skipped.contains(&crate::identity::CHECK_ASSETS));
    assert_eq!(state(&check(crate::export::Format::Markdown).unwrap()), crate::identity::STATE_VACUOUS);
    store::figure_assets::test_support::install(&store);
    let asset = crate::figures::test_support::import(&db, &store, &source);
    let scene = store.item_create(None, "scene", "Scene").unwrap();
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![crate::figures::tests::body(&asset), scene.id]).unwrap();
    for format in [crate::export::Format::Markdown, crate::export::Format::Docx, crate::export::Format::Epub] {
        assert_eq!(state(&check(format).unwrap()), crate::identity::STATE_RAN);
    }
    // A registered file that no longer verifies cannot earn a positive check.
    std::fs::write(crate::pictures::dir_for(&db).join(&asset.stored_name), b"changed").unwrap();
    assert!(check(crate::export::Format::Markdown).unwrap_err().contains("mismatch"));
}

#[test]
fn docx_publication_uses_native_notes_scopes_and_inline_media() {
    for (numbering, selected, sections, expected_numbers) in [
        ("book", false, 1, vec![1, 2, 3, 4, 5, 6]),
        ("story", false, 2, vec![1, 2, 3, 4, 1, 2]),
        ("chapter", false, 5, vec![1, 2, 1, 2, 1, 2]),
        ("story", true, 1, vec![1, 2, 3, 4]),
    ] {
        let fixture = fixture();
        fixture.store.set_meta("notes.numbering", numbering).unwrap();
        with_plan(&fixture, selected.then_some(fixture.stories[0].as_str()), |_book, _walk, plan| {
            assert_eq!(plan.notes.iter().map(|note| note.number).collect::<Vec<_>>(), expected_numbers);
            let bytes = publishing_fixture(|| render_scope_with(&fixture.db, "Collected", crate::export::Format::Docx,
                &crate::identity::Vault::default(), crate::strings::Strings::english(), None,
                selected.then_some(fixture.stories[0].as_str()))).unwrap().0.bytes;
            let entries = crate::epub::read_zip(&bytes).unwrap();
            let part = |name: &str| String::from_utf8(entries.iter().find(|(path, _)| path == name).unwrap().1.clone()).unwrap();
            for (path, bytes) in &entries {
                if path.ends_with(".xml") || path.ends_with(".rels") {
                    let mut reader = quick_xml::Reader::from_reader(bytes.as_slice());
                    loop { match reader.read_event().unwrap() { quick_xml::events::Event::Eof => break, _ => {} } }
                }
            }
            let document = part("word/document.xml");
            let notes = part("word/endnotes.xml");
            assert_eq!(document.matches("<w:endnoteReference ").count(), plan.notes.len());
            assert_eq!(notes.matches("<w:endnote w:id=").count(), plan.notes.len());
            let custom = plan.notes.iter().enumerate().any(|(index, note)| note.number != index + 1);
            assert_eq!(document.matches("w:customMarkFollows=\"1\"").count(), if custom { plan.notes.len() } else { 0 });
            for index in 1..=plan.notes.len() {
                assert!(document.contains(&format!("<w:endnoteReference w:id=\"{index}\"")));
                assert!(notes.contains(&format!("<w:endnote w:id=\"{index}\">")));
                if custom {
                    assert!(document.contains(&format!("w:id=\"{index}\" w:customMarkFollows=\"1\"/><w:t>{}</w:t>", plan.notes[index - 1].number)));
                }
            }
            assert!(notes.contains("w:type=\"separator\" w:id=\"-1\""));
            assert!(notes.contains("w:type=\"continuationSeparator\" w:id=\"0\""));
            assert!(notes.contains("second &lt;line&gt;"));
            assert_eq!(document.matches("<w:numRestart w:val=\"eachSect\"/>").count(), sections);
            assert_eq!(document.matches("<w:pos w:val=\"sectEnd\"/>").count(), sections);
            assert!(document.contains("Mixed legacy prose"));
            assert!(document.contains("descr=\"A &quot;quoted&quot; &lt;view&gt; &amp; sky\""));
            assert!(document.contains("caption 0 &amp; &lt;text&gt;"));
            assert!(document.contains("<w:t>* * *</w:t>"));
            assert_eq!(document.matches("<wp:inline ").count(), if selected { 2 } else { 3 });
            assert!(!document.contains("wp:anchor"));
            let rels = part("word/_rels/document.xml.rels");
            let types = part("[Content_Types].xml");
            assert!(rels.contains("/endnotes\" Target=\"endnotes.xml\""));
            assert!(types.contains("wordprocessingml.endnotes+xml"));
            assert!(rels.contains("/settings\" Target=\"settings.xml\""));
            assert!(types.contains("PartName=\"/word/settings.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml\""));
            let settings = part("word/settings.xml");
            assert!(settings.contains("<w:endnotePr><w:endnote w:id=\"-1\"/><w:endnote w:id=\"0\"/></w:endnotePr>"));
            for (index, asset) in plan.assets.values().enumerate() {
                let name = asset.href.strip_prefix("assets/").unwrap();
                assert!(rels.contains(&format!("Target=\"media/{name}\"")));
                assert!(document.contains(&format!("r:embed=\"rId{}\"", index + 2)));
                assert!(types.contains(&format!("ContentType=\"{}\"", asset.mime)));
                assert_eq!(entries.iter().find(|(path, _)| path == &format!("word/media/{name}")).unwrap().1, asset.bytes);
            }
            assert_eq!(plan.assets.len(), if selected { 1 } else { 2 });
            if selected { assert!(!notes.contains("note 1")); }
            if let Some(out) = std::env::var_os("GARRET_DOCX_TEST_OUTPUT") {
                std::fs::create_dir_all(&out).unwrap();
                std::fs::write(PathBuf::from(out).join(format!("{numbering}-{selected}.docx")), bytes).unwrap();
            }
        });
    }
}

#[test]
fn docx_non_contiguous_note_scope_resumes_its_planned_start() {
    let chapters: Vec<_> = ["a", "b", "c"].into_iter().map(|id| (id.to_string(), id.to_uppercase(), 0)).collect();
    let book = crate::export::Book { publication: None, single_scene: false, name: "Notes", contents_title: "Contents", front: &[], chapters: &chapters, back: &[] };
    let bodies = HashMap::from_iter(chapters.iter().map(|(id, _, _)| (id.clone(), json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"Prose"},
        {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000001","fmt":"text","body":"A note"}}
    ]}]}).to_string())));
    let scopes = crate::publication_plan::Scopes {
        by_item: HashMap::from([("a".into(), 0), ("b".into(), 1), ("c".into(), 0)]),
        rows: vec![crate::publication_plan::Scope { label: "Outer".into(), end: "c".into(), owner: None }, crate::publication_plan::Scope { label: "Inner".into(), end: "b".into(), owner: None }],
    };
    let plan = crate::publication_plan::Plan::build(&book, &bodies, scopes, |_| unreachable!()).unwrap();
    assert_eq!(plan.notes.iter().map(|note| note.number).collect::<Vec<_>>(), [1, 1, 2]);
    let rendered = crate::docx::render_planned(&book, &bodies, "en", Some(&plan)).unwrap();
    let entries = crate::epub::read_zip(&rendered.bytes).unwrap();
    let document = String::from_utf8_lossy(&entries.iter().find(|(name, _)| name == "word/document.xml").unwrap().1);
    let starts: Vec<_> = document.split("<w:numStart w:val=\"").skip(1).map(|tail| tail.split('"').next().unwrap()).collect();
    assert_eq!(starts, ["1", "1", "2"]);
    if let Some(out) = std::env::var_os("GARRET_DOCX_TEST_OUTPUT") {
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(PathBuf::from(out).join("non-contiguous.docx"), rendered.bytes).unwrap();
    }
}

#[test]
fn docx_turns_a_photo_upright_because_word_ignores_its_rotation_note() {
    let fixture = fixture();
    let photo = fixture.root.path().join("turned.jpg");
    std::fs::write(&photo, crate::publication_plan::image_metadata::tests::jpeg_fixture(6)).unwrap();
    let asset = crate::figures::test_support::import(&fixture.db, &fixture.store, &photo);
    let mut body: serde_json::Value = serde_json::from_str(&fixture.store.load_doc(&fixture.scenes[1]).unwrap().body).unwrap();
    body["content"][1]["attrs"]["asset_id"] = json!(asset.id);
    let conn = rusqlite::Connection::open(&fixture.db).unwrap();
    conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body.to_string(), fixture.scenes[1]]).unwrap();
    with_plan(&fixture, None, |book, walk, plan| {
        let rendered = crate::docx::render_planned(book, &walk.bodies, "en", Some(plan)).unwrap();
        let entries = crate::epub::read_zip(&rendered.bytes).unwrap();
        let turned = (crate::pictures::Format::Png, asset.height_px, asset.width_px);
        assert_ne!(turned.1, turned.2);
        assert!(entries.iter().filter(|(path, _)| path.starts_with("word/media/"))
            .any(|(_, bytes)| crate::pictures::inspect_original(bytes).unwrap() == turned));
    });
}

#[test]
fn epub_contents_put_chapter_notes_beside_a_nested_chapter() {
    let chapters = vec![
        ("p".to_string(), "Part *One* [a]".to_string(), 0), ("a".to_string(), "A".to_string(), 1),
        ("s".to_string(), "Scene".to_string(), 2), ("b".to_string(), "B".to_string(), 1),
    ];
    let book = crate::export::Book { publication: None, single_scene: false, name: "Notes", contents_title: "Contents", front: &[], chapters: &chapters, back: &[] };
    let bodies = HashMap::from([("s".to_string(), json!({"type":"doc","content":[{"type":"paragraph","content":[
        {"type":"text","text":"First line\nsecond line"},
        {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000001","fmt":"text","body":"A note"}}
    ]}]}).to_string())]);
    let scopes = crate::publication_plan::Scopes {
        by_item: chapters.iter().map(|(id, _, _)| (id.clone(), 0)).collect(),
        rows: vec![crate::publication_plan::Scope { label: "A".into(), end: "s".into(), owner: Some("a".into()) }],
    };
    let plan = crate::publication_plan::Plan::build(&book, &bodies, scopes, |_| unreachable!()).unwrap();
    let epub = crate::epub::render(&crate::epub::Epub { book: &book, plan: Some(&plan), notes_title: "Notes",
        bodies: &bodies, book_id: None, story_id: None, language: "en", font: "serif", style: Default::default(),
        openings: Default::default(), cover: None, modified: "2026-10-17T00:00:00Z", pin: None });
    let entries = crate::epub::read_zip(&epub).unwrap();
    let all: String = entries.iter().filter(|(name, _)| name.ends_with(".xhtml")).map(|(_, data)| String::from_utf8_lossy(data).into_owned()).collect();
    assert!(all.contains("First line<br/>second line"));
    let nav = String::from_utf8_lossy(&entries.iter().find(|(name, _)| name.ends_with("nav.xhtml")).unwrap().1).into_owned();
    assert!(nav.contains(">Part *One* [a]</a>"), "{nav}");
    assert!(!nav.contains("<li>\n<ol>") && !nav.contains("<li></li>"), "{nav}");
    // Depth of each label: the notes sit level with A and B, under the part.
    let depth = |label: &str| {
        let before = &nav[..nav.find(&format!(">{label}</a>")).unwrap_or_else(|| panic!("{label}: {nav}"))];
        before.matches("<ol>").count() - before.matches("</ol>").count()
    };
    assert_eq!([depth("A"), depth("Scene"), depth("Notes: A"), depth("B")], [2, 3, 2, 2], "{nav}");
}

#[test]
fn docx_distinct_asset_ids_with_identical_originals_share_a_media_part() {
    let fixture = fixture();
    let alias = crate::figures::test_support::import(&fixture.db, &fixture.store, &fixture.root.path().join("picked.png"));
    let mut body: serde_json::Value = serde_json::from_str(&fixture.store.load_doc(&fixture.scenes[1]).unwrap().body).unwrap();
    let mut duplicate = body["content"][1].clone();
    duplicate["attrs"]["id"] = json!("0199ed16-8c00-7000-8000-000000000099");
    duplicate["attrs"]["asset_id"] = json!(alias.id);
    body["content"].as_array_mut().unwrap().push(duplicate);
    let conn = rusqlite::Connection::open(&fixture.db).unwrap();
    conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body.to_string(), fixture.scenes[1]]).unwrap();
    with_plan(&fixture, None, |book, walk, plan| {
        assert_eq!(plan.assets.len(), 3);
        let rendered = crate::docx::render_planned(book, &walk.bodies, "en", Some(plan)).unwrap();
        let entries = crate::epub::read_zip(&rendered.bytes).unwrap();
        let media: Vec<_> = entries.iter().filter(|(name, _)| name.starts_with("word/media/")).collect();
        assert_eq!(media.len(), 2);
        let types = String::from_utf8_lossy(&entries.iter().find(|(name, _)| name == "[Content_Types].xml").unwrap().1);
        assert_eq!(types.matches("Extension=\"jpg\"").count(), 1);
        assert_eq!(types.matches("Extension=\"png\"").count(), 1);
        let document = String::from_utf8_lossy(&entries.iter().find(|(name, _)| name == "word/document.xml").unwrap().1);
        assert_eq!(document.matches("<wp:inline ").count(), 4);
        for id in 1..=4 { assert_eq!(document.matches(&format!("<wp:docPr id=\"{id}\"")).count(), 1); }
    });
}

fn check_links(entries: &[(String, Vec<u8>)]) {
    use quick_xml::{events::Event, Reader};
    let mut ids = HashMap::new();
    let mut links = Vec::new();
    let mut positions = HashMap::new();
    for (path, bytes) in entries.iter().filter(|(path, _)| path.ends_with(".xhtml")) {
        let mut reader = Reader::from_reader(bytes.as_slice());
        let mut local = std::collections::HashSet::new();
        loop {
            match reader.read_event().unwrap() {
                Event::Start(element) | Event::Empty(element) => {
                    for attr in element.attributes() {
                        let attr = attr.unwrap();
                        let value = attr
                            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                            .unwrap()
                            .into_owned();
                        match attr.key.as_ref() {
                            "id" => {
                                positions.insert((path.clone(), value.clone()), local.len());
                                assert!(local.insert(value), "duplicate ID in {path}");
                            }
                            "href" | "src" => links.push((path.clone(), value)),
                            _ => {}
                        }
                    }
                }
                Event::Eof => break,
                _ => {}
            }
        }
        ids.insert(path.clone(), local);
    }
    let spine = crate::epub::reading_order(entries);
    let mut previous = None;
    for (from, link) in links {
        assert!(
            !link.starts_with('/') && !link.contains(":"),
            "nonrelative link {link}"
        );
        let (file, fragment) = link
            .split_once('#')
            .map(|(a, b)| (a, Some(b)))
            .unwrap_or((&link, None));
        let target = Path::new(&from).parent().unwrap().join(file);
        let mut normalized = PathBuf::new();
        for component in target.components() {
            if component == std::path::Component::ParentDir {
                normalized.pop();
            } else {
                normalized.push(component);
            }
        }
        let target = normalized.to_str().unwrap();
        assert!(
            entries.iter().any(|(path, _)| path == target),
            "missing {link} from {from}"
        );
        if let Some(fragment) = fragment {
            assert!(ids[target].contains(fragment), "missing fragment {link}");
        }
        if from.ends_with("/nav.xhtml") && !link.ends_with(".css") {
            let doc = spine.iter().position(|(path, _)| path == target).unwrap();
            let position = fragment
                .map(|fragment| positions[&(target.to_string(), fragment.to_string())] + 1)
                .unwrap_or(0);
            let current = (doc, position);
            assert!(
                previous.is_none_or(|previous| previous <= current),
                "navigation moves backwards at {link}"
            );
            previous = Some(current);
        }
    }
}

#[test]
fn scoped_epub_notes_media_and_fallback_links_resolve() {
    let fixture = fixture();
    for numbering in ["book", "chapter", "story"] {
        fixture
            .store
            .set_meta("notes.numbering", numbering)
            .unwrap();
        for selected in [false, true] {
            with_plan(
                &fixture,
                selected.then_some(fixture.stories[0].as_str()),
                |book, walk, plan| {
                    assert_eq!(plan.notes.len(), if selected { 4 } else { 6 });
                    assert_eq!(plan.assets.len(), if selected { 1 } else { 2 });
                    assert_eq!(
                        plan.notes
                            .iter()
                            .map(|note| note.number)
                            .collect::<Vec<_>>(),
                        match (numbering, selected) {
                            ("chapter", true) => vec![1, 2, 1, 2],
                            ("chapter", false) => vec![1, 2, 1, 2, 1, 2],
                            (_, true) => vec![1, 2, 3, 4],
                            ("book", false) => vec![1, 2, 3, 4, 5, 6],
                            _ => vec![1, 2, 3, 4, 1, 2],
                        }
                    );
                    let bytes = epub(book, walk, plan);
                    let entries = crate::epub::read_zip(&bytes).unwrap();
                    check_links(&entries);
                    let media = entries
                        .iter()
                        .filter(|(name, _)| name.starts_with("OEBPS/assets/"))
                        .collect::<Vec<_>>();
                    assert_eq!(media.len(), if selected { 1 } else { 2 });
                    if selected {
                        assert!(media
                            .iter()
                            .all(|(name, _)| !name.contains(&fixture.assets[1].sha256)));
                    }
                    for (index, note) in plan.notes.iter().enumerate() {
                        let reference = entries
                            .iter()
                            .find(|(_, data)| {
                                String::from_utf8_lossy(data)
                                    .contains(&format!("id=\"ref-{}\"", index + 1))
                            })
                            .unwrap();
                        let target = entries
                            .iter()
                            .find(|(_, data)| {
                                String::from_utf8_lossy(data)
                                    .contains(&format!("id=\"note-{}\"", index + 1))
                            })
                            .unwrap();
                        let reference_text = String::from_utf8_lossy(&reference.1);
                        let target_text = String::from_utf8_lossy(&target.1);
                        let reference_name = Path::new(&reference.0)
                            .file_name()
                            .unwrap()
                            .to_str()
                            .unwrap();
                        let target_name =
                            Path::new(&target.0).file_name().unwrap().to_str().unwrap();
                        assert!(reference_text.contains(&format!(
                            "href=\"{target_name}#note-{}\">{}<",
                            index + 1,
                            note.number
                        )));
                        assert!(target_text.contains(&format!(
                            "href=\"{reference_name}#ref-{}\">{}<",
                            index + 1,
                            note.number
                        )));
                    }
                    let text = entries
                        .iter()
                        .filter(|(name, _)| name.ends_with(".xhtml"))
                        .map(|(_, bytes)| String::from_utf8_lossy(bytes))
                        .collect::<Vec<_>>()
                        .join("\n");
                    for expected in [
                        "epub:type=\"noteref\"",
                        "epub:type=\"endnote\"",
                        "epub:type=\"backlink\"",
                        "<figcaption>caption 0 &amp; &lt;text&gt;<br/>Photo: N</figcaption>",
                        "alt=\"A &quot;quoted&quot; &lt;view&gt; &amp; sky\"",
                        "<hr class=\"scene-break\"/>",
                        "literal [^1]",
                        "second &lt;line&gt;",
                        "class=\"page\"",
                        "Mixed legacy prose",
                    ] {
                        assert!(text.contains(expected), "{expected}");
                    }
                    if selected {
                        for excluded in ["note 1", "caption 1", "Story 1"] {
                            assert!(!text.contains(excluded), "{excluded}");
                        }
                    }
                    let opf = entries
                        .iter()
                        .find(|(name, _)| name.ends_with("content.opf"))
                        .unwrap();
                    assert!(String::from_utf8_lossy(&opf.1).contains("media-type=\"image/png\""));
                    assert_eq!(
                        String::from_utf8_lossy(&opf.1).contains("media-type=\"image/jpeg\""),
                        !selected
                    );
                    let css = &entries
                        .iter()
                        .find(|(name, _)| name.ends_with("style.css"))
                        .unwrap()
                        .1;
                    assert!(String::from_utf8_lossy(css).contains("break-before: page"));
                    if let Some(out) = std::env::var_os("GARRET_EPUB_TEST_OUTPUT") {
                        std::fs::create_dir_all(&out).unwrap();
                        std::fs::write(
                            PathBuf::from(out).join(format!("{numbering}-{selected}.epub")),
                            bytes,
                        )
                        .unwrap();
                    }
                },
            );
        }
    }
    // Missing unselected originals cannot block or leak into a selected-story export.
    std::fs::remove_file(
        crate::pictures::dir_for(&fixture.db).join(&fixture.assets[1].stored_name),
    )
    .unwrap();
    with_plan(&fixture, Some(&fixture.stories[0]), |book, walk, plan| {
        check_links(&crate::epub::read_zip(&epub(book, walk, plan)).unwrap());
    });
}

#[test]
fn publication_refusals_preserve_unknown_content_and_missing_originals() {
    let fixture = fixture();
    fixture.store.set_meta("notes.numbering", "future").unwrap();
    assert!(publication_scopes(&fixture.store)
        .err()
        .unwrap()
        .contains("unsupported note numbering"));
    fixture.store.delete_meta("notes.numbering").unwrap();
    let walk = walk_scope(&fixture.store, Some(&fixture.stories[0])).unwrap();
    let book = crate::export::Book { single_scene: false, ..book_of("N", &walk) };
    let build = |bodies: &HashMap<String, String>| {
        plan_of(&fixture, &book, bodies, crate::publication_plan::Scopes::book(&book))
    };
    assert!(build(&walk.bodies).is_ok());
    let original: serde_json::Value =
        serde_json::from_str(&walk.bodies[&fixture.scenes[0]]).unwrap();
    for (pointer, value) in [
        ("/content/0/content/1/attrs/fmt", json!("html")),
        (
            "/content/1/attrs/asset_id",
            json!("0199ed16-8c00-7000-8000-000000000099"),
        ),
        ("/content/1/attrs/alt", json!("  ")),
        ("/content/2/type", json!("future")),
    ] {
        let mut value_body = original.clone();
        *value_body.pointer_mut(pointer).unwrap() = value;
        let mut bodies = walk.bodies.clone();
        bodies.insert(fixture.scenes[0].clone(), value_body.to_string());
        assert!(build(&bodies).is_err(), "accepted {pointer}");
    }
    let note_only = HashMap::from([(
        fixture.scenes[0].clone(),
        json!({"type":"doc","content":[original["content"][0].clone()]}).to_string(),
    )]);
    assert!(
        Plan::build(&book, &note_only, Default::default(), |_| panic!(
            "no figure in this body"
        ))
        .err()
        .unwrap()
        .contains("missing note scope")
    );
    let path = crate::pictures::dir_for(&fixture.db).join(&fixture.assets[0].stored_name);
    let original_bytes = std::fs::read(&path).unwrap();
    let mut corrupt = original_bytes.clone();
    corrupt[20] ^= 1;
    std::fs::write(&path, corrupt).unwrap();
    assert!(build(&walk.bodies)
        .err()
        .unwrap()
        .contains("hash or size mismatch"));
    std::fs::remove_file(&path).unwrap();
    assert!(build(&walk.bodies).is_err());
    std::fs::write(&path, &original_bytes).unwrap();
    assert!(build(&walk.bodies).is_ok());
    let mut record = fixture.assets[0].clone();
    record.bytes += 1;
    assert!(Asset::verified(&record, original_bytes.clone()).is_err());
    record = fixture.assets[0].clone();
    record.mime = "image/jpeg".into();
    assert!(Asset::verified(&record, original_bytes.clone()).is_err());
    record = fixture.assets[0].clone();
    record.width_px += 1;
    assert!(Asset::verified(&record, original_bytes).is_err());
    #[cfg(unix)]
    {
        let dir = crate::pictures::dir_for(&fixture.db);
        let moved = fixture.root.path().join("retained-originals");
        std::fs::rename(&dir, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &dir).unwrap();
        assert!(build(&walk.bodies)
            .err()
            .unwrap()
            .contains("unsafe or missing original directory"));
        std::fs::remove_file(&dir).unwrap();
        std::fs::rename(&moved, &dir).unwrap();
        assert!(build(&walk.bodies).is_ok());
    }
    assert_eq!(fixture.store.user_version().unwrap(), 18);
    assert!(fixture.root.path().exists());
}

#[test]
fn unknown_node_epub_refuses_before_publishing_a_destination() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("book.db");
    let store = store::Store::open(&db).unwrap();
    let scene = store.item_create(None, "scene", "Scene").unwrap();
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![r#"{"type":"doc","content":[{"type":"scene_break"},{"type":"future","content":[{"type":"text","text":"Hidden prose"}]}]}"#, scene.id]).unwrap();
    let dest = root.path().join("book.epub");
    let error = export_as(
        &db,
        "Book",
        &dest,
        crate::export::Format::Epub,
        &crate::identity::Vault::default(),
        crate::strings::Strings::english(),
    )
    .unwrap_err();
    assert!(
        error.contains("unsupported document content"),
        "{error}"
    );
    assert!(!dest.exists());
    assert_eq!(store.user_version().unwrap(), 18);
}

#[test]
fn publication_rejects_xml_forbidden_note_caption_and_alt_characters() {
    let fixture = fixture();
    let walk = walk_scope(&fixture.store, Some(&fixture.stories[0])).unwrap();
    let book = crate::export::Book { single_scene: false, ..book_of("N", &walk) };
    let original: serde_json::Value =
        serde_json::from_str(&walk.bodies[&fixture.scenes[0]]).unwrap();
    for (field, pointer) in [
        ("note body", "/content/0/content/1/attrs/body"),
        ("caption", "/content/1/attrs/caption"),
        ("alternative text", "/content/1/attrs/alt"),
    ] {
        for invalid in [
            '\0', '\u{8}', '\u{b}', '\u{c}', '\u{e}', '\u{1f}', '\u{fffe}', '\u{ffff}',
        ] {
            let mut document = original.clone();
            *document.pointer_mut(pointer).unwrap() = json!(format!("before{invalid}after"));
            let bodies = HashMap::from([(fixture.scenes[0].clone(), document.to_string())]);
            let error = plan_of(&fixture, &book, &bodies, crate::publication_plan::Scopes::book(&book))
            .err()
            .unwrap();
            assert!(
                error.contains(field)
                    && error.contains("XML 1.0")
                    && error.contains(&format!("U+{:04X}", invalid as u32)),
                "{error}"
            );
        }
    }
}

#[test]
fn unknown_note_numbering_does_not_block_legacy_exports_or_preflight() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("book.db");
    let store = store::Store::open(&db).unwrap();
    store.item_create(None, "scene", "Scene").unwrap();
    store.set_meta("notes.numbering", "future").unwrap();
    let vault = crate::identity::Vault::default();
    for format in [
        crate::export::Format::Markdown,
        crate::export::Format::Docx,
        crate::export::Format::Pdf,
        crate::export::Format::Epub,
    ] {
        render_project(
            &db,
            "Book",
            format,
            &vault,
            crate::strings::Strings::english(),
        )
        .unwrap();
        preflight_of_store(&store, &db, "Book", format, &vault).unwrap();
    }
}

#[test]
fn scoped_markdown_uses_the_publication_plan_and_round_trips_its_package() {
    fn sequence(documents: &[serde_json::Value]) -> Vec<serde_json::Value> {
        let mut result = Vec::new();
        for block in documents.iter().flat_map(|doc| doc["content"].as_array().unwrap()) {
            if block["type"] == "scene_break" {
                result.push(block.clone());
            }
            for note in block.get("content").and_then(serde_json::Value::as_array).into_iter().flatten()
                .filter(|node| node["type"] == "endnote") {
                result.push(json!({"type":"endnote", "fmt":note["attrs"]["fmt"], "body":note["attrs"]["body"]}));
            }
        }
        result
    }
    let fixture = fixture();
    for numbering in ["book", "story", "chapter"] {
        fixture.store.set_meta("notes.numbering", numbering).unwrap();
        for story in [None, Some(fixture.stories[0].as_str())] {
            let (written, _, _, _, _, _) = publishing_fixture(|| render_scope_with(&fixture.db, "Collected", crate::export::Format::Markdown,
                &crate::identity::Vault::default(), crate::strings::Strings::english(), None, story)).unwrap();
            let text = written.text();
            assert!(text.starts_with(crate::markdown::MARKER));
            assert!(text.contains(r"\[^1\]"));
            assert!(text.contains("\n\n---\n"));
            assert!(text.contains("garret-figure:"));
            assert!(text.contains("caption 0"));
            check_destination_mode(&written, Dest::New).unwrap();
            let refusal = check_destination_mode(&written, Dest::Replace).unwrap_err();
            assert!(refusal.contains("cannot use Export as or replace files"), "{refusal}");
            let expected = with_plan(&fixture, story, |_, walk, plan| {
                let documents: Vec<_> = walk.front.iter().chain(&walk.chapters).chain(&walk.back)
                    .filter_map(|(id, _, _)| plan.documents.get(id).cloned()).collect();
                sequence(&documents)
            });
            assert_eq!(written.assets.len(), if story.is_some() { 1 } else { 2 });
            if story.is_some() { assert!(!text.contains("note 1")); assert!(!text.contains("caption 1")); }
            let package = tempfile::tempdir().unwrap();
            let dest = package.path().join("book.md");
            crate::markdown_package::publish(&dest, &written.bytes, &written.assets).unwrap();
            for (path, bytes) in &written.assets {
                assert!(path.starts_with("assets/")); assert!(!Path::new(path).is_absolute());
                assert_eq!(std::fs::read(package.path().join(path)).unwrap(), *bytes);
            }
            let parsed = crate::import::read_package(text, "book", package.path()).unwrap();
            assert_eq!(parsed.assets, written.assets);
            assert_eq!(parsed.inspected_assets.len(), written.assets.len());
            let imported_dir = tempfile::tempdir().unwrap();
            let made = crate::projects::create_imported_package(imported_dir.path(), &parsed, &crate::strings::Strings::english()).unwrap();
            let reopened = store::Store::open_readonly(Path::new(&made.path)).unwrap();
            assert_eq!(reopened.figure_assets().unwrap().len(), parsed.assets.len());
            for asset in reopened.figure_assets().unwrap() {
                crate::figures::verify_original(&crate::pictures::dir_for(Path::new(&made.path)).join(&asset.stored_name), &asset).unwrap();
            }
            assert!(crate::validation::validate(Path::new(&made.path)).unwrap().ok);
            let bodies: Vec<serde_json::Value> = parsed.imported.items.iter().filter_map(|item|
                item.body.as_ref().map(|body| serde_json::from_str(body).unwrap())).collect();
            assert_eq!(sequence(&bodies), expected);
            for figure in bodies.iter().flat_map(|doc| doc["content"].as_array().unwrap()).filter(|node| node["type"] == "figure") {
                assert!(parsed.inspected_assets.values().any(|asset| figure["attrs"]["asset_id"] == asset.id));
                assert!(!fixture.assets.iter().any(|asset| figure["attrs"]["asset_id"] == asset.id));
            }
            let serialized = serde_json::to_string(&bodies).unwrap();
            assert!(serialized.contains("A literal [^1] & 😀"));
            assert!(serialized.contains("second <line>"));
            assert!(serialized.contains("A \\\"quoted\\\" <view> & sky"));
            assert!(serialized.contains("\"width\":\"page\""));
            let notes: Vec<_> = bodies.iter().flat_map(|doc| doc["content"].as_array().unwrap()).flat_map(|block|
                block.get("content").and_then(serde_json::Value::as_array).into_iter().flatten())
                .filter(|node| node["type"] == "endnote").collect();
            assert_eq!(notes.len(), if story.is_some() { 4 } else { 6 });
            let ids: std::collections::HashSet<_> = notes.iter().map(|node| node["attrs"]["id"].as_str().unwrap()).collect();
            assert_eq!(ids.len(), notes.len());
            assert!(!ids.contains("0199ed16-8c00-7000-8000-000000000001"));
            let third = text.lines().any(|line| line.starts_with("[^s") && line.split_once("]: ").is_some_and(|(key, _)| key.ends_with("-3")));
            if numbering == "chapter" { assert!(!third); }
            if numbering == "story" { assert!(third); }
        }
    }
}

#[test]
fn activated_markdown_conversion_publishes_and_imports_notes() {
    let fixture = fixture();
    let dest = fixture.root.path().join("book.md");
    let before = fixture.store.documents().unwrap();
    export_as(&fixture.db, "Collected", &dest, crate::export::Format::Markdown,
        &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
    assert!(dest.exists());
    assert!(fixture.root.path().join("assets").exists());
    assert!(check_save_as(&fixture.db, "Collected", crate::export::Format::Markdown,
        &crate::identity::Vault::default(), crate::strings::Strings::english(), None).unwrap_err().contains("Markdown packages cannot use Export as"));
    let source = fixture.root.path().join("source.md");
    std::fs::write(&source, format!("{}# Book\n\n## Scene\n\ntext[^s1-1]\n\n[^s1-1]: note\n", crate::markdown::MARKER)).unwrap();
    let library = fixture.root.path().join("library");
    let home = fixture.root.path().join("home");
    let imported = crate::import_path(&home, &library, &source, &crate::strings::Strings::english()).unwrap();
    let store = store::Store::open_readonly(Path::new(&imported.summary.path)).unwrap();
    assert!(store.documents().unwrap().values().any(|body| body.contains("endnote")));
    assert_eq!(fixture.store.documents().unwrap(), before);
    assert_eq!(fixture.store.user_version().unwrap(), 18);
}

#[test]
fn mirror_fixture_copies_require_the_new_schema_and_use_relative_hashed_assets() {
    let fixture = fixture();
    with_plan(&fixture, Some(&fixture.stories[0]), |_, _, plan| {
        let item = fixture.store.items().unwrap().into_iter().find(|item| item.id == fixture.scenes[0]).unwrap();
        assert!(crate::mirror::planned_file(&item, 17, plan).is_err());
        assert!(crate::mirror::planned_file(&item, 19, plan).is_err());
        rusqlite::Connection::open(&fixture.db).unwrap().pragma_update(None, "user_version", 18).unwrap();
        let schema = fixture.store.user_version().unwrap();
        assert_eq!(schema, 18);
        let copy = crate::mirror::planned_file(&item, schema, plan).unwrap();
        assert!(copy.text().contains("document_format: 18\n"));
        assert_eq!(copy.assets.len(), 1);
        for path in copy.assets.keys() {
            assert!(path.starts_with("assets/"));
            assert!(path.contains(&fixture.assets[0].sha256));
            assert!(!Path::new(path).is_absolute());
        }
        let out = tempfile::tempdir().unwrap();
        crate::markdown_package::publish(&out.path().join("scene.md"), &copy.bytes, &copy.assets).unwrap();
        let old = crate::mirror::read_file(copy.text()).unwrap();
        assert_eq!(old.extra, ["document_format"]);
        let body = copy.text().split_once("---\n\n").unwrap().1;
        let package = format!("{}{body}", crate::markdown::MARKER);
        let parsed = crate::import::read_package(&package, "scene", out.path()).unwrap();
        assert_eq!(parsed.assets, copy.assets);
        assert!(parsed.imported.items.iter().filter_map(|item| item.body.as_ref()).any(|body| body.contains("endnote")));
        let legacy = crate::mirror::file_body(&item, Some(&fixture.store.load_doc(&item.id).unwrap().body));
        assert!(!legacy.contains("document_format:"));
        let destination = fixture.root.path().join("production-mirror");
        crate::mirror::pass(&fixture.db, "book", "Book", &destination, 0, &Default::default()).unwrap();
        let manifest: crate::recovery::Manifest<crate::mirror::MirrorEntry> = crate::recovery::read_manifest(&destination).unwrap();
        let entry = manifest.entries.iter().find(|entry| entry.id == item.id).unwrap();
        let written = destination.join(&entry.path);
        assert_eq!(std::fs::read_to_string(&written).unwrap(), copy.text());
        for (href, bytes) in &copy.assets {
            assert_eq!(std::fs::read(written.parent().unwrap().join(href)).unwrap(), *bytes);
        }
        // Marker removal still cannot turn an atom-bearing scene into inbound prose.
        std::fs::write(&written, copy.text().replace("document_format: 18\n", "")).unwrap();
        let rows = crate::mirror::change_set(&destination, &manifest.entries, &fixture.store.items().unwrap(),
            &fixture.store.documents().unwrap(), &fixture.store.document_revs().unwrap(), &crate::mirror::detect(&destination));
        assert!(!rows.iter().find(|row| row.id == item.id).unwrap().can_accept);
        let doc = fixture.store.load_doc(&item.id).unwrap();
        let mut draft: serde_json::Value = serde_json::from_str(&doc.body).unwrap();
        for block in draft["content"].as_array_mut().unwrap() {
            if block["type"] == "figure" { block["attrs"]["alt"] = json!(""); }
        }
        fixture.store.flush(&[store::FlushEntry { item_id: item.id.clone(), base_rev: doc.rev, body: draft.to_string(), comments: None }]).unwrap();
        crate::mirror::pass(&fixture.db, "book", "Book", &destination, 1, &Default::default()).unwrap();
        let copied: crate::recovery::Manifest<crate::mirror::MirrorEntry> = crate::recovery::read_manifest(&destination).unwrap();
        assert_eq!(copied.completeness.unreadable_bodies, 0);
        // Changed asset bytes are retained and fail the next pass explicitly.
        let href = copy.assets.keys().next().unwrap();
        std::fs::write(written.parent().unwrap().join(href), b"external original").unwrap();
        let error = crate::mirror::pass(&fixture.db, "book", "Book", &destination, 1, &Default::default()).unwrap_err();
        assert!(error.contains("differs"));
        assert_eq!(std::fs::read(written.parent().unwrap().join(href)).unwrap(), b"external original");
    });
}

#[test]
fn pdf_publication_reuses_scopes_assets_in_production() {
    let fixture = fixture();
    for numbering in ["book", "chapter", "story"] {
        fixture.store.set_meta("notes.numbering", numbering).unwrap();
        for selected in [false, true] {
            let story = selected.then_some(fixture.stories[0].as_str());
            with_plan(&fixture, story, |book, _, plan| {
                let (written, _, _, _, _, _) = publishing_fixture(|| render_scope_with(&fixture.db, "Collected", crate::export::Format::Pdf,
                    &crate::identity::Vault::default(), crate::strings::Strings::english(), None, story)).unwrap();
                let html = written.text();
                let flow = html.split("<div id=\"proof-flow\">\n").nth(1).unwrap().split("</div>\n<div id=\"proof-leaves\">").next().unwrap();
                for note in &plan.notes {
                    assert!(flow.contains(&format!("<sup class=\"proof-noteref\">{}</sup>", note.number)));
                    assert!(flow.contains(&format!("<p class=\"proof-note\">{}. {}", note.number, crate::epub::xml_escape(&note.body))));
                }
                for (end, groups) in &plan.endnotes {
                    let rows: Vec<_> = book.front.iter().chain(book.chapters).chain(book.back).collect();
                    let end_index = rows.iter().position(|row| row.0 == *end).unwrap();
                    let begin = flow.find(&format!("id=\"{}\"", crate::pdf::anchor_id(end))).unwrap();
                    let limit = rows.get(end_index + 1).map(|row| flow.find(&format!("id=\"{}\"", crate::pdf::anchor_id(&row.0))).unwrap()).unwrap_or(flow.len());
                    let after_heading = &flow[begin..limit];
                    assert_eq!(after_heading.matches("<p class=\"proof-note\">").count(), groups.values().map(Vec::len).sum::<usize>());
                    for notes in groups.values() { for index in notes {
                        assert!(after_heading.contains(&format!("<p class=\"proof-note\">{}. {}", plan.notes[*index].number, crate::epub::xml_escape(&plan.notes[*index].body))));
                    }}
                }
                assert!(flow.contains("data-proof-leaf=\"interior\""));
                assert!(flow.contains("role=\"separator\""));
                assert!(flow.contains("Mixed legacy prose"));
                assert!(!flow.contains("<p><figure"));
                assert!(flow.contains("alt=\"A &quot;quoted&quot; &lt;view&gt; &amp; sky\""));
                assert_eq!(flow.matches("data:image/png;base64,").count(), 2);
                assert_eq!(flow.contains("data:image/jpeg;base64,"), !selected);
                if selected { assert!(!flow.contains("note 1")); assert!(!flow.contains("caption 1")); }
            });
        }
    }
    let (written, _, _, _, _, _) = render_project(&fixture.db, "Collected", crate::export::Format::Pdf,
        &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
    assert!(written.text().contains("proof-noteref"));
    assert_eq!(fixture.store.user_version().unwrap(), 18);
}

fn publishing_fixture<T>(run: impl FnOnce() -> T) -> T {
    assert!(!PUBLICATION_FIXTURE.replace(true));
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { PUBLICATION_FIXTURE.set(false); }
    }
    let _reset = Reset;
    run()
}

#[test]
fn markdown_package_replace_refusal_reaches_save_as_and_export_wiring() {
    let fixture = fixture();
    let format = crate::export::Format::Markdown;
    let vault = crate::identity::Vault::default();
    let strings = crate::strings::Strings::english();
    publishing_fixture(|| {
        let refusal = "cannot use Export as or replace files";
        assert!(check_save_as(&fixture.db, "Collected", format, &vault, strings, None).unwrap_err().contains(refusal));
        let dest = fixture.root.path().join("existing.md");
        std::fs::write(&dest, b"writer's file").unwrap();
        let error = export_scope_into_with(&fixture.db, "Collected", &dest, Dest::Replace, format,
            &vault, strings, None, |_| panic!("conversion must not run for a refused replacement")).unwrap_err();
        assert!(error.contains(refusal), "{error}");
        assert_eq!(std::fs::read(&dest).unwrap(), b"writer's file");
        assert!(!fixture.root.path().join("assets").exists());
        let dest = fixture.root.path().join("fresh.md");
        let result = export_scope_into_with(&fixture.db, "Collected", &dest, Dest::New, format, &vault, strings, None, Ok).unwrap();
        assert!(result.assets_written);
        assert!(dest.is_file());
    });
}

#[test]
fn planned_xml_exports_strip_prose_including_whole_runs_and_count_only_the_selected_story() {
    let fixture = fixture();
    let conn = rusqlite::Connection::open(&fixture.db).unwrap();
    for id in &fixture.scenes {
        let mut body: serde_json::Value = serde_json::from_str(&fixture.store.load_doc(id).unwrap().body).unwrap();
        body["content"][0]["content"].as_array_mut().unwrap().push(json!({"type":"text","text":"\u{b}"}));
        conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body.to_string(),id]).unwrap();
    }
    publishing_fixture(|| {
        for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
            for (story, expected) in [(None, 2), (Some(fixture.stories[0].as_str()), 1)] {
                let dest = fixture.root.path().join(format!("{}-{expected}",format.id()));
                let result = export_scope_into_with(&fixture.db, "Collected", &dest, Dest::New, format,
                    &crate::identity::Vault::default(), crate::strings::Strings::english(), story, Ok).unwrap();
                assert_eq!(result.xml_characters_removed, expected);
                let entries = crate::epub::read_zip(&std::fs::read(dest).unwrap()).unwrap();
                for (path, bytes) in entries {
                    if path.ends_with(".xml") || path.ends_with(".xhtml") {
                        assert!(!bytes.contains(&11), "{path}");
                    }
                }
            }
        }
    });
}


#[test]
fn xml_export_cleanup_covers_publication_attributes_and_note_scope_titles() {
    static LOCALE: crate::strings::Locale = crate::strings::Locale::new("en", &[
        ("book.contents", "Contents"),
        ("book.notes", "No\u{1}tes\u{b}heading"),
    ]);
    let fixture = fixture();
    fixture.store.set_meta("notes.numbering", "chapter").unwrap();
    let items = fixture.store.items().unwrap();
    let scene = items.iter().find(|item| item.id == fixture.scenes[0]).unwrap();
    let chapter = items.iter().find(|item| Some(&item.id) == scene.parent_id.as_ref()).unwrap();
    fixture.store.item_rename(&chapter.id, "Sec\u{1}tion\u{b}title", chapter.rev).unwrap();
    let mut document: serde_json::Value = serde_json::from_str(&fixture.store.load_doc(&scene.id).unwrap().body).unwrap();
    for (pointer, text) in [
        ("/content/0/content/1/attrs/body", "No\u{1}te\u{b}body"),
        ("/content/1/attrs/caption", "Cap\u{1}tion\u{b}text"),
        ("/content/1/attrs/alt", "Al\u{1}t\u{b}text"),
    ] {
        *document.pointer_mut(pointer).unwrap() = json!(text);
    }
    let source = document.to_string();
    let conn = rusqlite::Connection::open(&fixture.db).unwrap();
    conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![source, scene.id]).unwrap();
    for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
        let (written, _, _, _, removed, _) = publishing_fixture(|| render_scope_with(&fixture.db, "Book", format,
            &crate::identity::Vault::default(), crate::strings::Strings::new(&LOCALE), None, None)).unwrap();
        assert_eq!(removed, if format == crate::export::Format::Epub { 10 } else { 8 });
        let xml = super::xml_metadata_tests::xml_parts(&written);
        for text in ["Section title", "Note body", "Caption text", "Alt text"] {
            assert!(xml.contains(text), "{format:?}: missing {text}");
        }
        if format == crate::export::Format::Epub {
            assert!(xml.contains("Notes heading: Section title"));
        }
        assert_eq!(fixture.store.load_doc(&scene.id).unwrap().body, source);
        assert_eq!(fixture.store.items().unwrap().into_iter().find(|item| item.id == chapter.id).unwrap().title, "Sec\u{1}tion\u{b}title");
    }
}


#[test]
fn schema18_reader_exports_existing_nodes_without_the_fixture_override() {
    let root = tempfile::tempdir().unwrap();
    let db = root.path().join("reader.db");
    let (store, id, body) = crate::store::test_support::reader_fixture(&db);
    assert!(!PUBLICATION_FIXTURE.get());
    for format in [crate::export::Format::Markdown, crate::export::Format::Epub, crate::export::Format::Docx, crate::export::Format::Pdf] {
        let (written, _, _, _, _, _) = render_project(&db, "Reader", format,
            &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
        assert!(!written.bytes.is_empty());
    }
    assert_eq!(store.load_doc(&id).unwrap().body, body);
    assert_eq!(store.user_version().unwrap(), 18);
}

#[test]
fn the_epub_preview_lists_each_figure_image_and_serves_it_by_key() {
    // The page's CSP allows `data:` and nothing that resolves a path inside the
    // archive, so `../assets/<hash>.<ext>` never loads. The payload names every
    // figure source (minus its leading `../`) and carries no bytes; each name
    // fetches the stored original.
    let fixture = fixture();
    let preview = preview_of(&fixture.db, "Collected", &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
    let mut sources: Vec<&str> = preview.documents.iter()
        .flat_map(|doc| doc.xhtml.split("<img src=\"../").skip(1).map(|rest| rest.split('"').next().unwrap()))
        .collect();
    sources.sort_unstable();
    sources.dedup();
    assert_eq!(sources.len(), 2, "{sources:?}");
    let mut listed: Vec<&str> = preview.figure_keys.iter().map(String::as_str).collect();
    listed.sort_unstable();
    assert_eq!(listed, sources);
    let jpeg = include_bytes!("../../../fixtures/two-halves.jpg");
    for (asset, original, mime, ext) in [(&fixture.assets[0], crate::figures::tests::PNG, "image/png", "png"), (&fixture.assets[1], &jpeg[..], "image/jpeg", "jpg")] {
        let key = format!("assets/{}.{ext}", asset.sha256);
        assert!(listed.contains(&key.as_str()), "{key} in {listed:?}");
        let served = crate::figures::archive_asset(&fixture.store.figure_assets().unwrap(), &fixture.db, &key).unwrap();
        assert_eq!(
            crate::figures::archive_image(&fixture.db, &served).unwrap(),
            format!("data:{mime};base64,{}", crate::pictures::base64(original))
        );
    }
    assert!(preview.cover_data_uri.is_none());
}

#[test]
fn a_preview_image_key_is_only_ever_a_registered_hash() {
    let fixture = fixture();
    let sha = &fixture.assets[0].sha256;
    let upper = sha.to_uppercase();
    let unregistered = "0".repeat(64);
    for key in [
        String::new(),
        format!("../assets/{sha}.png"),
        format!("assets/../{sha}.png"),
        format!("assets/{sha}.png/../../x"),
        format!("assets/{sha}/x.png"),
        format!("assets/{upper}.png"),
        format!("assets/{}.png", &sha[1..]),
        format!("assets/{sha}.gif"),
        format!("assets/{sha}.jpg"),
        format!("assets/{sha}"),
        format!("assets/{sha}.png\0"),
        format!("assets/{}.png", fixture.assets[0].stored_name),
        format!("assets/{unregistered}.png"),
    ] {
        assert!(crate::figures::archive_asset(&fixture.store.figure_assets().unwrap(), &fixture.db, &key).is_err(), "{key:?}");
    }
}

#[test]
fn a_preview_image_that_changed_on_disk_is_refused() {
    let fixture = fixture();
    let asset = &fixture.assets[0];
    let served = crate::figures::archive_asset(&fixture.store.figure_assets().unwrap(), &fixture.db, &format!("assets/{}.png", asset.sha256)).unwrap();
    std::fs::write(crate::pictures::dir_for(&fixture.db).join(&asset.stored_name), b"changed").unwrap();
    assert!(crate::figures::archive_image(&fixture.db, &served).unwrap_err().contains("mismatch"));
}

#[test]
fn every_format_keeps_the_place_of_a_figure_and_its_caption() {
    use crate::export::Format;
    let fixture = fixture();
    let place = |align: serde_json::Value| {
        let body: String = rusqlite::Connection::open(&fixture.db).unwrap()
            .query_row("SELECT body FROM doc WHERE item_id=?1", [&fixture.scenes[1]], |row| row.get(0)).unwrap();
        let mut body: serde_json::Value = serde_json::from_str(&body).unwrap();
        let attrs = body["content"][1]["attrs"].as_object_mut().unwrap();
        attrs.remove("align"); attrs.remove("caption_align");
        attrs.extend(align.as_object().unwrap().clone());
        rusqlite::Connection::open(&fixture.db).unwrap()
            .execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body.to_string(), fixture.scenes[1]]).unwrap();
    };
    let render = |format| publishing_fixture(|| render_scope_with(&fixture.db, "Collected", format,
        &crate::identity::Vault::default(), crate::strings::Strings::english(), None, Some(fixture.stories[1].as_str()))).unwrap().0;
    let part = |format, name: &str| {
        let entries = crate::epub::read_zip(&render(format).bytes).unwrap();
        entries.iter().filter(|(path, _)| path.ends_with(name)).map(|(_, bytes)| String::from_utf8_lossy(bytes).into_owned()).collect::<String>()
    };
    // Centered books keep the output they always had.
    assert!(part(Format::Epub, ".xhtml").contains("<figure class=\"half\">"));
    assert!(!part(Format::Epub, "style.css").contains("placed"));
    assert!(!part(Format::Docx, "word/document.xml").contains("w:ind w:left"));
    assert!(!render(Format::Markdown).text().contains("align"));
    for (attrs, class, indent, image, caption) in [
        (json!({"align":"left"}), "half placed left", (0, 4680), "left", "center"),
        (json!({"align":"right","caption_align":"left"}), "half placed right caption-left", (4680, 0), "right", "left"),
        (json!({"caption_align":"right"}), "half placed caption-right", (2340, 2340), "center", "right"),
    ] {
        place(attrs.clone());
        assert!(part(Format::Epub, ".xhtml").contains(&format!("<figure class=\"{class}\">")), "{class}");
        assert!(part(Format::Epub, "style.css").contains("figure.placed.half { width: 50%;"));
        let document = part(Format::Docx, "word/document.xml");
        let ind = format!("<w:ind w:left=\"{}\" w:right=\"{}\" w:firstLine=\"0\"/>", indent.0, indent.1);
        assert!(document.contains(&format!("{ind}<w:jc w:val=\"{image}\"/></w:pPr><w:r><w:drawing>")), "{document}");
        assert!(document.contains(&format!("<w:keepLines/>{ind}<w:jc w:val=\"{caption}\"/>")), "{document}");
        let markdown = render(Format::Markdown);
        let package = tempfile::tempdir().unwrap();
        crate::markdown_package::publish(&package.path().join("book.md"), &markdown.bytes, &markdown.assets).unwrap();
        let parsed = crate::import::read_package(markdown.text(), "book", package.path()).unwrap();
        let back = parsed.imported.items.iter().filter_map(|item| item.body.as_ref())
            .flat_map(|body| serde_json::from_str::<serde_json::Value>(body).unwrap()["content"].as_array().unwrap().clone())
            .find(|block| block["type"] == "figure").unwrap();
        for key in ["align", "caption_align"] { assert_eq!(back["attrs"].get(key), attrs.get(key), "{key}"); }
        assert!(crate::import::read_package(&markdown.text().replace("align\":\"", "align\":\"x"), "book", package.path()).is_err());
    }
}

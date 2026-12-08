//! Local workstation commands for Pennant Social.
//!
//! These commands hash media, check queued posts, and verify Ed25519
//! entitlements on this machine. Baseline local posting, the Agency seat
//! cap, and US iOS Safari checkout stay in the TypeScript entitlement rules.
//!
//! Copyright (c) 2026 Alan Woodyard <alan@alanwoodyard.com>

use std::fs::File;
use std::io::Read;
use std::path::Path;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use unicode_segmentation::UnicodeSegmentation;

const AGENCY_MAX_SEATS: i64 = 5;
const STUDIO_MAX_SEATS: i64 = 1;
const BASELINE_MAX_SEATS: i64 = 1;
const STUDIO_PRICE_USD: i64 = 49;
const AGENCY_PRICE_USD: i64 = 149;
const OFFLINE_GRACE_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const ED25519_SPKI_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

struct TierCatalog {
    price: i64,
    max_seats: i64,
    paid: bool,
}

fn catalog_for(tier: &str) -> Option<TierCatalog> {
    match tier {
        "baseline" => Some(TierCatalog {
            price: 0,
            max_seats: BASELINE_MAX_SEATS,
            paid: false,
        }),
        "pennant-studio" => Some(TierCatalog {
            price: STUDIO_PRICE_USD,
            max_seats: STUDIO_MAX_SEATS,
            paid: true,
        }),
        "pennant-agency" => Some(TierCatalog {
            price: AGENCY_PRICE_USD,
            max_seats: AGENCY_MAX_SEATS,
            paid: true,
        }),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaHash {
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueBatchItem {
    pub protocol: String,
    pub text: String,
    pub scheduled_for: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueBatchRow {
    pub index: usize,
    pub protocol: Option<String>,
    pub due: bool,
    pub empty: bool,
    pub over_limit: bool,
    pub length: usize,
    pub limit: Option<usize>,
    pub unit: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueBatchReport {
    pub checked: usize,
    pub due: usize,
    pub empty: usize,
    pub over_limit: usize,
    pub rows: Vec<QueueBatchRow>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitlementClaims {
    pub key: String,
    pub email: String,
    pub tier: String,
    pub seats: i64,
    #[serde(default)]
    pub expires_at: Option<String>,
    pub deployment: String,
    #[serde(default)]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitlementCheck {
    pub valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub tier: String,
    pub price_usd_per_year: i64,
    pub max_seats: i64,
    pub in_grace: bool,
    pub offline: bool,
    pub local_posting: bool,
    pub self_hosted: bool,
}

pub fn hash_bytes(bytes: &[u8]) -> String {
    hex_encode(Sha256::digest(bytes).as_slice())
}

pub fn hash_file(path: &Path) -> Result<MediaHash, String> {
    let mut file = File::open(path).map_err(|err| err.to_string())?;
    let meta = file.metadata().map_err(|err| err.to_string())?;
    if !meta.is_file() {
        return Err("Path is not a file".to_string());
    }
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    loop {
        let read = file.read(&mut buf).map_err(|err| err.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        total += read as u64;
    }
    Ok(MediaHash {
        sha256: hex_encode(hasher.finalize().as_slice()),
        bytes: total,
    })
}

pub fn inspect_queue_batch(items: &[QueueBatchItem], now_ms: i64) -> QueueBatchReport {
    let rows: Vec<QueueBatchRow> = items
        .iter()
        .enumerate()
        .map(|(index, item)| measure_queue_row(index, item, now_ms))
        .collect();
    QueueBatchReport {
        checked: rows.len(),
        due: rows.iter().filter(|row| row.due).count(),
        empty: rows.iter().filter(|row| row.empty).count(),
        over_limit: rows.iter().filter(|row| row.over_limit).count(),
        rows,
    }
}

pub fn verify_entitlement(
    claims: &EntitlementClaims,
    public_key: Option<&str>,
    now_ms: i64,
) -> EntitlementCheck {
    let Some(catalog) = catalog_for(&claims.tier) else {
        return failed_check("baseline", "Unknown product tier");
    };
    let mut base = EntitlementCheck {
        valid: false,
        reason: None,
        tier: claims.tier.clone(),
        price_usd_per_year: catalog.price,
        max_seats: catalog.max_seats,
        in_grace: false,
        offline: true,
        local_posting: true,
        self_hosted: true,
    };

    if !catalog.paid {
        if claims
            .signature
            .as_ref()
            .is_some_and(|value| !value.is_empty())
        {
            if let Err(reason) = verify_signature(claims, public_key) {
                base.reason = Some(reason);
                return base;
            }
        }
        base.valid = true;
        return base;
    }

    if claims.key.trim().is_empty() || claims.email.trim().is_empty() {
        base.reason = Some("Malformed license payload".to_string());
        return base;
    }
    if claims.seats < 1 || claims.seats > catalog.max_seats {
        base.reason = Some("Seat count exceeds the tier".to_string());
        return base;
    }
    let Some(expires_at) = claims.expires_at.as_deref().filter(|value| !value.is_empty()) else {
        base.reason = Some("Malformed license payload".to_string());
        return base;
    };
    let Some(expiry_ms) = parse_rfc3339_ms(expires_at) else {
        base.reason = Some("Invalid expiration timestamp".to_string());
        return base;
    };
    if now_ms > expiry_ms.saturating_add(OFFLINE_GRACE_MS) {
        base.reason = Some("License expired. Please renew your annual seat.".to_string());
        return base;
    }
    if let Err(reason) = verify_signature(claims, public_key) {
        base.reason = Some(reason);
        return base;
    }
    base.valid = true;
    base.in_grace = now_ms > expiry_ms;
    base
}

fn failed_check(tier: &str, reason: &str) -> EntitlementCheck {
    let catalog = catalog_for(tier).expect("fallback tier is known");
    EntitlementCheck {
        valid: false,
        reason: Some(reason.to_string()),
        tier: tier.to_string(),
        price_usd_per_year: catalog.price,
        max_seats: catalog.max_seats,
        in_grace: false,
        offline: true,
        local_posting: true,
        self_hosted: true,
    }
}

fn canonical_entitlement(claims: &EntitlementClaims) -> String {
    format!(
        "pennant-entitlement-v1\n{}\n{}\n{}\n{}\n{}\n{}",
        claims.tier,
        claims.email.trim().to_lowercase(),
        claims.seats,
        claims.expires_at.as_deref().unwrap_or(""),
        claims.deployment,
        claims.key.trim(),
    )
}

fn verify_signature(claims: &EntitlementClaims, public_key: Option<&str>) -> Result<(), String> {
    let Some(signature) = claims.signature.as_deref().filter(|value| !value.is_empty()) else {
        return Err("Cryptographic signature mismatch".to_string());
    };
    let key = load_public_key(public_key.unwrap_or(""))?;
    let sig = load_signature(signature)?;
    let message = canonical_entitlement(claims);
    key.verify(message.as_bytes(), &sig)
        .map_err(|_| "Cryptographic signature mismatch".to_string())
}

fn load_public_key(material: &str) -> Result<VerifyingKey, String> {
    let trimmed = material.trim();
    let raw = if trimmed.contains("BEGIN PUBLIC KEY") {
        let body: String = trimmed
            .lines()
            .filter(|line| !line.contains("BEGIN") && !line.contains("END"))
            .collect();
        let der = STANDARD
            .decode(body.trim())
            .map_err(|_| "Ed25519 public key required".to_string())?;
        if der.len() != ED25519_SPKI_PREFIX.len() + 32 || !der.starts_with(ED25519_SPKI_PREFIX) {
            return Err("Ed25519 public key required".to_string());
        }
        der[ED25519_SPKI_PREFIX.len()..].to_vec()
    } else if trimmed.len() == 64 && trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
        hex_decode(trimmed).ok_or_else(|| "Ed25519 public key required".to_string())?
    } else {
        return Err("Ed25519 public key required".to_string());
    };
    let bytes: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| "Ed25519 public key required".to_string())?;
    VerifyingKey::from_bytes(&bytes).map_err(|_| "Ed25519 public key required".to_string())
}

fn load_signature(signature: &str) -> Result<Signature, String> {
    let trimmed = signature.trim();
    let bytes = if trimmed.len() == 128 && trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
        hex_decode(trimmed).ok_or_else(|| "Cryptographic signature mismatch".to_string())?
    } else {
        let decoded = STANDARD
            .decode(trimmed)
            .map_err(|_| "Cryptographic signature mismatch".to_string())?;
        if decoded.len() != 64 {
            return Err("Cryptographic signature mismatch".to_string());
        }
        decoded
    };
    Signature::from_slice(&bytes).map_err(|_| "Cryptographic signature mismatch".to_string())
}

fn measure_queue_row(index: usize, item: &QueueBatchItem, now_ms: i64) -> QueueBatchRow {
    let protocol = canonical_post_protocol(&item.protocol);
    let empty = item.text.trim().is_empty();
    let (length, limit, unit) = match protocol {
        Some("bluesky") => (grapheme_len(&item.text), Some(300usize), Some("grapheme")),
        Some("mastodon") => (utf16_len(&item.text), Some(500usize), Some("char")),
        Some("nostr") => (utf16_len(&item.text), Some(1000usize), Some("char")),
        Some("matrix") => (utf16_len(&item.text), Some(4000usize), Some("char")),
        _ => (utf16_len(&item.text), None, None),
    };
    let over_limit = limit.is_some_and(|cap| length > cap);
    let due = parse_rfc3339_ms(&item.scheduled_for).is_some_and(|due_at| due_at <= now_ms);
    QueueBatchRow {
        index,
        protocol: protocol.map(str::to_string),
        due,
        empty,
        over_limit,
        length,
        limit,
        unit: unit.map(str::to_string),
    }
}

fn canonical_post_protocol(protocol: &str) -> Option<&'static str> {
    match protocol.trim().to_lowercase().as_str() {
        "bluesky" | "bsky" | "atproto" => Some("bluesky"),
        "mastodon" | "activitypub" => Some("mastodon"),
        "nostr" => Some("nostr"),
        "matrix" => Some("matrix"),
        _ => None,
    }
}

fn grapheme_len(text: &str) -> usize {
    text.graphemes(true).count()
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

pub fn parse_rfc3339_ms(input: &str) -> Option<i64> {
    let value = input.trim();
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i32 = value.get(0..4)?.parse().ok()?;
    let month: i32 = value.get(5..7)?.parse().ok()?;
    let day: i32 = value.get(8..10)?.parse().ok()?;
    let hour: i32 = value.get(11..13)?.parse().ok()?;
    let minute: i32 = value.get(14..16)?.parse().ok()?;
    let second: i32 = value.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || hour > 23
        || minute > 59
        || second > 59
        || day < 1
        || day > days_in_month(year, month)?
    {
        return None;
    }
    let rest = value.get(19..)?;
    let (millis, zone) = if let Some(fraction) = rest.strip_prefix('.') {
        let digits = fraction.chars().take_while(|ch| ch.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        let mut padded = fraction.get(..digits)?.to_string();
        if padded.len() > 3 {
            padded.truncate(3);
        }
        while padded.len() < 3 {
            padded.push('0');
        }
        let millis: i64 = padded.parse().ok()?;
        (millis, fraction.get(digits..)?)
    } else {
        (0, rest)
    };
    if zone != "Z" && zone != "z" {
        return None;
    }
    let days = days_from_civil(year, month, day)?;
    Some(days * 86_400_000 + hour as i64 * 3_600_000 + minute as i64 * 60_000 + second as i64 * 1_000 + millis)
}

fn days_in_month(year: i32, month: i32) -> Option<i32> {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 => Some(if leap { 29 } else { 28 }),
        _ => None,
    }
}

fn days_from_civil(year: i32, month: i32, day: i32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = (year - era * 400) as u64;
    let month_prime = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = yoe * 365 + yoe / 4 - yoe / 100 + day_of_year as u64;
    Some(era as i64 * 146_097 + day_of_era as i64 - 719_468)
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let mut index = 0;
    while index < bytes.len() {
        let hi = hex_val(bytes[index])?;
        let lo = hex_val(bytes[index + 1])?;
        out.push((hi << 4) | lo);
        index += 2;
    }
    Some(out)
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[tauri::command]
fn hash_media_sha256(bytes_base64: String) -> Result<MediaHash, String> {
    let bytes = STANDARD
        .decode(bytes_base64.trim())
        .map_err(|err| err.to_string())?;
    Ok(MediaHash {
        sha256: hash_bytes(&bytes),
        bytes: bytes.len() as u64,
    })
}

#[tauri::command]
fn hash_media_file(path: String) -> Result<MediaHash, String> {
    hash_file(Path::new(&path))
}

#[tauri::command]
fn check_queue_batch(items: Vec<QueueBatchItem>, now_ms: i64) -> QueueBatchReport {
    inspect_queue_batch(&items, now_ms)
}

#[tauri::command]
fn verify_entitlement_offline(
    claims: EntitlementClaims,
    public_key: Option<String>,
    now_ms: i64,
) -> EntitlementCheck {
    verify_entitlement(&claims, public_key.as_deref(), now_ms)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            hash_media_sha256,
            hash_media_file,
            check_queue_batch,
            verify_entitlement_offline
        ])
        .run(tauri::generate_context!())
        .expect("error while running pennant social");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const AGENCY_PUBLIC_KEY: &str =
        "8db109698ef51b8225b7f144395b27bec6ea2de6c7b1f3991b00b5ec454b5683";
    const AGENCY_SIGNATURE: &str =
        "938d80c5376af1a4514a4bad3691a380788be441649ecdf46e1583a38b3db77d516755ad0eb2153cb09029e48f534dc1c95186bb21586848121781f9133deb07";
    const AGENCY_EXPIRY_MS: i64 = 1_811_808_000_000;

    fn agency_claims(seats: i64) -> EntitlementClaims {
        EntitlementClaims {
            key: "agency-5".to_string(),
            email: "Desk@Example.com".to_string(),
            tier: "pennant-agency".to_string(),
            seats,
            expires_at: Some("2027-06-01T00:00:00.000Z".to_string()),
            deployment: "hosted".to_string(),
            signature: Some(AGENCY_SIGNATURE.to_string()),
        }
    }

    #[test]
    fn hashes_known_sha256_vectors() {
        assert_eq!(
            hash_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hash_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn hashes_a_local_file_without_returning_bytes() {
        let path = std::env::temp_dir().join("pennant-media-hash-abc.txt");
        {
            let mut file = File::create(&path).expect("temp file");
            file.write_all(b"abc").expect("write");
        }
        let hashed = hash_file(&path).expect("hash");
        let _ = std::fs::remove_file(&path);
        assert_eq!(hashed.bytes, 3);
        assert_eq!(
            hashed.sha256,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(hash_file(Path::new("C:/pennant-missing-media.bin")).is_err());
    }

    #[test]
    fn queue_batch_flags_limits_and_due_times() {
        let now = parse_rfc3339_ms("2026-12-08T12:00:00.000Z").expect("now");
        let report = inspect_queue_batch(
            &[
                QueueBatchItem {
                    protocol: "bluesky".to_string(),
                    text: "a".repeat(301),
                    scheduled_for: "2026-12-08T00:00:00.000Z".to_string(),
                },
                QueueBatchItem {
                    protocol: "mastodon".to_string(),
                    text: "a".repeat(500),
                    scheduled_for: "2027-01-01T00:00:00.000Z".to_string(),
                },
                QueueBatchItem {
                    protocol: "bsky".to_string(),
                    text: "   ".to_string(),
                    scheduled_for: "2026-01-01T00:00:00.000Z".to_string(),
                },
                QueueBatchItem {
                    protocol: "mastodon".to_string(),
                    text: "👍".to_string(),
                    scheduled_for: "not-a-date".to_string(),
                },
            ],
            now,
        );
        assert_eq!(report.checked, 4);
        assert_eq!(report.over_limit, 1);
        assert_eq!(report.empty, 1);
        assert!(report.rows[0].due);
        assert!(report.rows[0].over_limit);
        assert_eq!(report.rows[0].length, 301);
        assert_eq!(report.rows[0].limit, Some(300));
        assert!(!report.rows[1].due);
        assert!(!report.rows[1].over_limit);
        assert_eq!(report.rows[1].length, 500);
        assert!(report.rows[2].empty);
        assert_eq!(report.rows[2].protocol.as_deref(), Some("bluesky"));
        assert_eq!(report.rows[3].length, 2);
        assert!(!report.rows[3].due);
        assert_eq!(grapheme_len("e\u{0301}"), 1);
    }

    #[test]
    fn agency_cap_stays_at_five_and_baseline_posting_stays_open() {
        assert_eq!(catalog_for("pennant-agency").unwrap().max_seats, 5);
        assert!(!catalog_for("baseline").unwrap().paid);
        let before = AGENCY_EXPIRY_MS - 1;
        let ok = verify_entitlement(&agency_claims(5), Some(AGENCY_PUBLIC_KEY), before);
        assert!(ok.valid);
        assert_eq!(ok.max_seats, 5);
        assert_eq!(ok.price_usd_per_year, 149);
        assert!(ok.local_posting);
        assert!(ok.offline);
        assert!(!ok.in_grace);

        let over = verify_entitlement(&agency_claims(6), Some(AGENCY_PUBLIC_KEY), before);
        assert!(!over.valid);
        assert_eq!(over.reason.as_deref(), Some("Seat count exceeds the tier"));
        assert_eq!(over.max_seats, 5);
        assert!(over.local_posting);

        let baseline = verify_entitlement(
            &EntitlementClaims {
                key: String::new(),
                email: String::new(),
                tier: "baseline".to_string(),
                seats: 1,
                expires_at: None,
                deployment: "local".to_string(),
                signature: None,
            },
            None,
            before,
        );
        assert!(baseline.valid);
        assert_eq!(baseline.price_usd_per_year, 0);
        assert!(baseline.local_posting);
        assert!(baseline.self_hosted);
    }

    #[test]
    fn pem_key_matches_raw_key_and_grace_window_is_seven_days() {
        let pem = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAjbEJaY71G4Ilt/FEOVsnvsbqLebHsfOZGwC17EVLVoM=\n-----END PUBLIC KEY-----\n";
        let in_grace = verify_entitlement(
            &agency_claims(5),
            Some(pem),
            AGENCY_EXPIRY_MS + 1_000,
        );
        assert!(in_grace.valid);
        assert!(in_grace.in_grace);

        let at_grace_end = verify_entitlement(
            &agency_claims(5),
            Some(AGENCY_PUBLIC_KEY),
            AGENCY_EXPIRY_MS + OFFLINE_GRACE_MS,
        );
        assert!(at_grace_end.valid);
        assert!(at_grace_end.in_grace);

        let expired = verify_entitlement(
            &agency_claims(5),
            Some(AGENCY_PUBLIC_KEY),
            AGENCY_EXPIRY_MS + OFFLINE_GRACE_MS + 1,
        );
        assert!(!expired.valid);
        assert_eq!(
            expired.reason.as_deref(),
            Some("License expired. Please renew your annual seat.")
        );
        assert!(expired.local_posting);

        let mut tampered = agency_claims(5);
        tampered.email = "other@example.com".to_string();
        let mismatch = verify_entitlement(&tampered, Some(AGENCY_PUBLIC_KEY), AGENCY_EXPIRY_MS - 1);
        assert!(!mismatch.valid);
        assert_eq!(
            mismatch.reason.as_deref(),
            Some("Cryptographic signature mismatch")
        );
    }

    #[test]
    fn parses_utc_timestamps_used_by_the_node_verifier() {
        assert_eq!(
            parse_rfc3339_ms("2027-06-01T00:00:00.000Z"),
            Some(AGENCY_EXPIRY_MS)
        );
        assert_eq!(
            parse_rfc3339_ms("2024-01-01T00:00:00Z"),
            Some(1_704_067_200_000)
        );
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("2023-02-29T00:00:00Z"), None);
        assert_eq!(parse_rfc3339_ms("2024-02-29T00:00:00Z").is_some(), true);
    }
}

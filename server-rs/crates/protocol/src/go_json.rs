use std::collections::BTreeMap;

use serde_json::Value;

/// Encodes canonical durable v1 params JSON with sorted object keys and HTML-safe escaping.
///
/// Add shared golden vectors before extending the accepted numeric or raw-JSON shapes.
pub fn to_go_json(value: &Value) -> Result<String, serde_json::Error> {
    let value = sort_objects(value);
    Ok(serde_json::to_string(&value)?
        .replace('&', "\\u0026")
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029"))
}

fn sort_objects(value: &Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.iter().map(sort_objects).collect()),
        Value::Object(values) => {
            let sorted: BTreeMap<_, _> = values
                .iter()
                .map(|(key, value)| (key.clone(), sort_objects(value)))
                .collect();
            let mut result = serde_json::Map::with_capacity(sorted.len());
            for (key, value) in sorted {
                result.insert(key, value);
            }
            Value::Object(result)
        }
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::Value;

    use super::to_go_json;

    const FIXTURE: &str = include_str!("../../../../protocol/fixtures/v1/server_compat.json");

    #[derive(Deserialize)]
    struct Fixture {
        version: u32,
        #[serde(rename = "goJson")]
        go_json: Vec<GoJsonCase>,
    }

    #[derive(Deserialize)]
    struct GoJsonCase {
        name: String,
        value: Value,
        json: String,
    }

    #[test]
    fn map_and_primitive_encoding_matches_go_golden() {
        let fixture: Fixture = serde_json::from_str(FIXTURE).expect("valid compatibility fixture");
        assert_eq!(fixture.version, 1);
        assert!(!fixture.go_json.is_empty());
        for case in fixture.go_json {
            assert_eq!(
                to_go_json(&case.value).expect("JSON encoding"),
                case.json,
                "{}",
                case.name
            );
        }
    }
}

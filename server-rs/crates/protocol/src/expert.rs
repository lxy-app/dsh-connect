use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MobileGeneratedExpertRef {
    pub name: String,
    pub revision: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileGeneratedExpert {
    pub name: String,
    #[serde(rename = "displayName")]
    pub display_name: String,
    pub description: String,
    pub profession: String,
    pub revision: String,
    pub command: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MobileGeneratedExpertListResponse {
    #[serde(default, deserialize_with = "null_default")]
    pub experts: Vec<MobileGeneratedExpert>,
    #[serde(
        rename = "unavailableCount",
        default,
        deserialize_with = "null_default"
    )]
    pub unavailable_count: i32,
}

fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

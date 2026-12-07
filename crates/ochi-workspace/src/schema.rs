//! JSON Schema compilation and tool argument validation.

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use jsonschema::paths::{Location, LocationSegment};
use jsonschema::{Draft, Retrieve, Uri, Validator};
use parking_lot::Mutex;
use serde::de::{Deserialize, Deserializer, Error as _, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

use crate::error::{ToolArgumentCode, ToolArgumentError};

const MAX_CACHED_VALIDATORS: usize = 128;
const MAX_MESSAGE_CHARS: usize = 500;

/// Refuses network and filesystem `$ref` resolution.
struct RejectExternalRefs;

impl Retrieve for RejectExternalRefs {
    fn retrieve(
        &self,
        uri: &Uri<String>,
    ) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
        Err(format!("external schema reference is not allowed: {uri}").into())
    }
}

/// Bounded cache of compiled validators for built-in and MCP tool schemas.
#[derive(Default)]
pub struct SchemaRegistry {
    cache: Mutex<HashMap<String, Arc<Validator>>>,
}

impl fmt::Debug for SchemaRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SchemaRegistry")
            .field("cached_validators", &self.cache.lock().len())
            .finish()
    }
}

impl SchemaRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Compiles a tool input schema (Draft 2020-12 unless it declares a dialect), rejecting
    /// non-object schemas and external references.
    pub fn compile(&self, schema: &Value) -> Result<Arc<Validator>, ToolArgumentError> {
        let invalid = |code, message: String| ToolArgumentError::new(code, "$", message);
        let Some(object) = schema.as_object() else {
            return Err(invalid(
                ToolArgumentCode::InvalidSchema,
                "tool input schema must be an object".to_owned(),
            ));
        };
        if object.get("$schema").is_some_and(|d| !d.is_string()) {
            return Err(invalid(
                ToolArgumentCode::InvalidSchema,
                "schema dialect must be a URI string".to_owned(),
            ));
        }

        let cache_key = schema.to_string();
        if let Some(validator) = self.cache.lock().get(&cache_key) {
            return Ok(Arc::clone(validator));
        }

        let mut options = jsonschema::options().with_retriever(RejectExternalRefs);
        if !object.contains_key("$schema") {
            options = options.with_draft(Draft::Draft202012);
        }
        let validator = Arc::new(options.build(schema).map_err(|err| {
            let message = err.to_string();
            let code = if message.contains("Unknown") || message.contains("draft") {
                ToolArgumentCode::UnsupportedSchema
            } else {
                ToolArgumentCode::InvalidSchema
            };
            invalid(code, truncate(&message))
        })?);

        let mut cache = self.cache.lock();
        if cache.len() >= MAX_CACHED_VALIDATORS {
            cache.clear();
        }
        cache.insert(cache_key, Arc::clone(&validator));
        Ok(validator)
    }

    /// Validates raw model arguments: one JSON object, without duplicate keys, matching `schema`.
    pub fn validate_arguments(
        &self,
        tool_name: &str,
        schema: &Value,
        raw_args: &[u8],
    ) -> Result<(), ToolArgumentError> {
        let validator = self
            .compile(schema)
            .map_err(|err| err.with_tool(tool_name))?;
        let invalid = |path: String, message: String| {
            ToolArgumentError::new(ToolArgumentCode::InvalidArguments, path, message)
                .with_tool(tool_name)
        };
        let UniqueKeys(arguments) = serde_json::from_slice(raw_args)
            .map_err(|err| invalid("$".to_owned(), truncate(&err.to_string())))?;
        if !arguments.is_object() {
            return Err(invalid(
                "$".to_owned(),
                "tool arguments must be an object".to_owned(),
            ));
        }
        validator
            .validate(&arguments)
            .map_err(|err| invalid(json_path(err.instance_path()), truncate(&err.to_string())))
    }
}

/// `$.key[0]` form of a location inside the arguments.
fn json_path(location: &Location) -> String {
    location
        .iter()
        .fold("$".to_owned(), |path, segment| match segment {
            LocationSegment::Property(key) => format!("{path}.{key}"),
            LocationSegment::Index(index) => format!("{path}[{index}]"),
        })
}

fn truncate(message: &str) -> String {
    message.chars().take(MAX_MESSAGE_CHARS).collect()
}

/// A JSON value whose objects have no duplicate keys. `serde_json` alone resolves duplicates
/// last-wins, which would let this check and the bridge read different arguments.
/// `serde_json`'s recursion limit (128) bounds how deeply arguments may nest.
struct UniqueKeys(Value);

impl<'de> Deserialize<'de> for UniqueKeys {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniqueKeysVisitor).map(Self)
    }
}

struct UniqueKeysVisitor;

impl<'de> Visitor<'de> for UniqueKeysVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_f64<E>(self, value: f64) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_string<E>(self, value: String) -> Result<Value, E> {
        Ok(value.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(UniqueKeys(item)) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some((key, UniqueKeys(value))) = map.next_entry::<String, UniqueKeys>()? {
            if object.contains_key(&key) {
                return Err(A::Error::custom(format!("duplicate JSON property: {key}")));
            }
            object.insert(key, value);
        }
        Ok(Value::Object(object))
    }
}

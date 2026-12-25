//! Framing and decoding at the daemon's HTTP boundary.

use std::collections::BTreeMap;

use axum::{
    extract::Request,
    http::{HeaderMap, Method, header},
};
use futures_util::TryStreamExt;
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};

pub const MAX_BODY: usize = 1_048_576;

pub type Code = (u16, &'static str, &'static str);
pub const INVALID: Code = (400, "invalid_request", "Invalid management request");
pub const BAD_FIELDS: Code = (
    422,
    "validation_failed",
    "Invalid fields for this operation",
);
pub const SCOPE: Code = (
    403,
    "scope_denied",
    "Request is outside the permitted scope",
);

pub fn one<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>, Code> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let first = values
        .next()
        .map(|value| value.to_str().map_err(|_| INVALID))
        .transpose()?;
    if values.next().is_some() {
        return Err(INVALID);
    }
    Ok(first)
}

pub fn query(raw: Option<&str>) -> Result<BTreeMap<String, String>, Code> {
    fn component(value: &str) -> Option<String> {
        let mut decoded = Vec::with_capacity(value.len());
        let mut input = value.bytes();
        while let Some(byte) = input.next() {
            decoded.push(match byte {
                b'+' => b' ',
                b'%' => {
                    let a = char::from(input.next()?).to_digit(16)?;
                    let b = char::from(input.next()?).to_digit(16)?;
                    (a * 16 + b) as u8
                }
                _ => byte,
            });
        }
        String::from_utf8(decoded).ok()
    }
    let mut out = BTreeMap::new();
    if let Some(raw) = raw {
        for pair in raw.split('&') {
            let (k, v) = pair.split_once('=').ok_or(INVALID)?;
            let key = component(k).filter(|k| !k.is_empty()).ok_or(INVALID)?;
            let value = component(v).ok_or(INVALID)?;
            if out.insert(key, value).is_some() {
                return Err(INVALID);
            }
        }
    }
    Ok(out)
}

pub fn read_method(method: &Method) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
}

pub async fn v1_body(request: Request) -> Result<Value, Code> {
    let headers = request.headers();
    if headers.contains_key(header::TRANSFER_ENCODING) {
        return Err(INVALID);
    }
    if headers.contains_key(header::CONTENT_ENCODING) {
        return Err((415, "unsupported_media_type", "Send uncompressed JSON"));
    }
    let length = one(headers, "content-length")?.ok_or((
        411,
        "length_required",
        "Content-Length is required",
    ))?;
    if length.is_empty() || !length.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(INVALID);
    }
    let size = length
        .parse::<usize>()
        .map_err(|_| (413, "body_too_large", "Request body exceeds the limit"))?;
    if size > MAX_BODY {
        return Err((413, "body_too_large", "Request body exceeds the limit"));
    }
    if size != 0 {
        let content_type = one(headers, "content-type")?.unwrap_or_default();
        if !content_type
            .split(';')
            .next()
            .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
        {
            return Err((415, "unsupported_media_type", "Send application/json"));
        }
    }
    let bytes = bounded(request, MAX_BODY).await?;
    if size != bytes.len() {
        return Err(INVALID);
    }
    if size == 0 {
        Ok(Value::Null)
    } else {
        strict_json(&bytes)
    }
}

pub async fn bounded(request: Request, bound: usize) -> Result<axum::body::Bytes, Code> {
    tokio::time::timeout(std::time::Duration::from_secs(5), async move {
        let mut stream = request.into_body().into_data_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.try_next().await.map_err(|_| INVALID)? {
            if chunk.len() > bound.saturating_sub(bytes.len()) {
                return Err((413, "body_too_large", "Request body exceeds the limit"));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(axum::body::Bytes::from(bytes))
    })
    .await
    .map_err(|_| (408, "invalid_request", "Request body timed out"))?
}

#[derive(Clone, Copy)]
struct Strict(u8);

impl<'de> DeserializeSeed<'de> for Strict {
    type Value = Value;
    fn deserialize<D: de::Deserializer<'de>>(self, de: D) -> Result<Value, D::Error> {
        de.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Strict {
    type Value = Value;
    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("JSON with unique keys and bounded depth")
    }
    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
        if v.unsigned_abs() > 9_007_199_254_740_991 {
            return Err(E::custom("unsafe integer"));
        }
        Ok(v.into())
    }
    fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
        if v > 9_007_199_254_740_991 {
            return Err(E::custom("unsafe integer"));
        }
        Ok(v.into())
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        serde_json::Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("nonfinite number"))
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
        if self.0 >= 32 {
            return Err(de::Error::custom("nested JSON limit"));
        }
        let mut out = Vec::new();
        while let Some(item) = items.next_element_seed(Self(self.0 + 1))? {
            out.push(item)
        }
        Ok(Value::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut items: A) -> Result<Value, A::Error> {
        if self.0 >= 32 {
            return Err(de::Error::custom("nested JSON limit"));
        }
        let mut out = Map::new();
        while let Some(key) = items.next_key::<String>()? {
            if out.contains_key(&key) {
                return Err(de::Error::custom("duplicate field"));
            }
            let value = items.next_value_seed(Self(self.0 + 1))?;
            out.insert(key, value);
        }
        Ok(Value::Object(out))
    }
}

fn strict_json(bytes: &[u8]) -> Result<Value, Code> {
    let mut de = serde_json::Deserializer::from_slice(bytes);
    let value = Strict(0).deserialize(&mut de).map_err(|_| INVALID)?;
    de.end().map_err(|_| INVALID)?;
    Ok(value)
}

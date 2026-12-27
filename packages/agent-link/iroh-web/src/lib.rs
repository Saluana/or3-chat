//! Build each feature separately. The connector only needs the Noise module.
use getrandom as _; // Select the Web Crypto entropy source in both builds.
use wasm_bindgen::JsError;

#[cfg(feature = "noise")]
mod noise;
#[cfg(feature = "transport")]
mod transport;

fn err(error: impl std::fmt::Display) -> JsError {
    JsError::new(&error.to_string())
}

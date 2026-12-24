use crate::err;
use iroh::{
    Endpoint, EndpointAddr, RelayMode, RelayUrl, SecretKey,
    endpoint::{Connection, QuicTransportConfig, RecvStream, SendStream, VarInt, presets},
};
use js_sys::Uint8Array;
use tokio::sync::Mutex;
use wasm_bindgen::prelude::*;

const ALPN: &[u8] = b"or3/agent-link/1";
const MAX: usize = 64 * 1024 + 1; // one byte for the provider's frame kind

/// The browser's name on the relay for this page. The secret never leaves wasm.
#[wasm_bindgen]
pub struct Identity(SecretKey);

#[wasm_bindgen]
impl Identity {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Identity {
        Identity(SecretKey::generate())
    }

    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.0.public().to_string()
    }
}

#[wasm_bindgen]
pub struct IrohPipe {
    endpoint: Endpoint,
    connection: Connection,
    send: Mutex<SendStream>,
    recv: Mutex<RecvStream>,
}

#[wasm_bindgen]
impl IrohPipe {
    /// Only the supplied relay and endpoint ID. No address lookup or publication.
    pub async fn connect(
        identity: &Identity,
        id: String,
        relay: String,
    ) -> Result<IrohPipe, JsError> {
        let secret = identity.0.clone();
        let relay: RelayUrl = relay.parse().map_err(err)?;
        let addr = EndpointAddr::new(id.parse().map_err(err)?).with_relay_url(relay.clone());
        let transport = QuicTransportConfig::builder()
            .max_idle_timeout(Some(VarInt::from_u32(18_000).into()))
            .max_concurrent_bidi_streams(0u8.into())
            .max_concurrent_uni_streams(0u8.into())
            .build();
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(secret)
            .transport_config(transport)
            .relay_mode(RelayMode::custom([relay]))
            .bind()
            .await
            .map_err(err)?;
        let connection = endpoint.connect(addr, ALPN).await.map_err(err)?;
        let (send, recv) = connection.open_bi().await.map_err(err)?;
        Ok(IrohPipe {
            endpoint,
            connection,
            send: Mutex::new(send),
            recv: Mutex::new(recv),
        })
    }

    pub async fn send(&self, message: Uint8Array) -> Result<(), JsError> {
        let size = message.length() as usize;
        if !(1..=MAX).contains(&size) {
            return Err(JsError::new("invalid_frame"));
        }
        let mut bytes = vec![0u8; 4 + size];
        bytes[..4].copy_from_slice(&(size as u32).to_be_bytes());
        message.copy_to(&mut bytes[4..]);
        self.send.lock().await.write_all(&bytes).await.map_err(err)
    }

    pub async fn receive(&self) -> Result<Uint8Array, JsError> {
        let mut recv = self.recv.lock().await;
        let mut head = [0u8; 4];
        recv.read_exact(&mut head).await.map_err(err)?;
        let size = u32::from_be_bytes(head) as usize;
        if !(1..=MAX).contains(&size) {
            return Err(JsError::new("invalid_frame"));
        }
        let mut body = vec![0u8; size];
        recv.read_exact(&mut body).await.map_err(err)?;
        Ok(Uint8Array::from(body.as_slice()))
    }

    pub async fn close(&self) {
        self.connection.close(0u8.into(), b"");
        self.endpoint.close().await;
    }
}

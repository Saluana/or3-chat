//! The protocol layer chooses a fixed suite, authenticates peer_key and binds the
//! version and provider in the prologue. Only snow handles Noise state and keys.
use crate::err;
use js_sys::Uint8Array;
use snow::{Builder, HandshakeState, TransportState};
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

enum State {
    Handshake(Box<HandshakeState>),
    Transport(Box<TransportState>),
    Dead,
}

#[wasm_bindgen]
pub struct Channel {
    state: State,
}

fn builder(pattern: &str) -> Result<Builder<'static>, JsError> {
    match pattern {
        "Noise_XX_25519_ChaChaPoly_SHA256"
        | "Noise_IK_25519_ChaChaPoly_SHA256"
        | "Noise_XX_25519_ChaChaPoly_BLAKE2s"
        | "Noise_IK_25519_ChaChaPoly_BLAKE2s" => Ok(Builder::new(pattern.parse().map_err(err)?)),
        _ => Err(JsError::new("unsupported_pattern")),
    }
}

/// Returns 32 private bytes followed by 32 public bytes. Wipe the JS copy after use.
#[wasm_bindgen]
pub fn new_key(pattern: &str) -> Result<Uint8Array, JsError> {
    let pair = builder(pattern)?.generate_keypair().map_err(err)?;
    let private = Zeroizing::new(pair.private);
    let result = Uint8Array::new_with_length(64);
    result.subarray(0, 32).copy_from(&private);
    result.subarray(32, 64).copy_from(&pair.public);
    Ok(result)
}

#[wasm_bindgen]
impl Channel {
    #[wasm_bindgen(constructor)]
    pub fn new(
        pattern: &str,
        first: bool,
        private: Vec<u8>,
        peer: Option<Vec<u8>>,
        prologue: &[u8],
    ) -> Result<Channel, JsError> {
        let private = Zeroizing::new(private);
        let needs_peer = first && pattern.starts_with("Noise_IK_");
        if private.len() != 32
            || peer.is_some() != needs_peer
            || peer.as_ref().is_some_and(|key| key.len() != 32)
        {
            return Err(JsError::new("invalid_key"));
        }
        let mut b = builder(pattern)?
            .prologue(prologue)
            .map_err(err)?
            .local_private_key(&private)
            .map_err(err)?;
        if let Some(key) = &peer {
            b = b.remote_public_key(key).map_err(err)?;
        }
        let hs = if first {
            b.build_initiator()
        } else {
            b.build_responder()
        }
        .map_err(err)?;
        Ok(Channel {
            state: State::Handshake(Box::new(hs)),
        })
    }

    pub fn write(&mut self, plain: Vec<u8>) -> Result<Uint8Array, JsError> {
        let plain = Zeroizing::new(plain);
        if plain.len() > 65535 {
            return Err(JsError::new("too_large"));
        }
        let mut out = Zeroizing::new(vec![0u8; plain.len() + 128]);
        let result = match &mut self.state {
            State::Handshake(s) => s.write_message(&plain, &mut out),
            State::Transport(s) => s.write_message(&plain, &mut out),
            State::Dead => return Err(JsError::new("channel_closed")),
        };
        self.complete(result, &out)
    }

    /// Any read failure permanently aborts both directions, including during XX or IK.
    pub fn read(&mut self, sealed: &[u8]) -> Result<Uint8Array, JsError> {
        if sealed.len() > 65535 {
            self.state = State::Dead;
            return Err(JsError::new("too_large"));
        }
        let mut out = Zeroizing::new(vec![0u8; sealed.len()]);
        let result = match &mut self.state {
            State::Handshake(s) => s.read_message(sealed, &mut out),
            State::Transport(s) => s.read_message(sealed, &mut out),
            State::Dead => return Err(JsError::new("channel_closed")),
        };
        self.complete(result, &out)
    }

    fn complete(
        &mut self,
        result: Result<usize, snow::Error>,
        out: &[u8],
    ) -> Result<Uint8Array, JsError> {
        match result {
            Ok(n) => Ok(Uint8Array::from(&out[..n])),
            Err(e) => {
                self.state = State::Dead;
                Err(err(e))
            }
        }
    }

    pub fn handshake_hash(&self) -> Result<Vec<u8>, JsError> {
        match &self.state {
            State::Handshake(s) => Ok(s.get_handshake_hash().to_vec()),
            _ => Err(JsError::new("not_handshaking")),
        }
    }

    pub fn peer_key(&self) -> Option<Vec<u8>> {
        match &self.state {
            State::Handshake(s) => s.get_remote_static().map(<[u8]>::to_vec),
            State::Transport(s) => s.get_remote_static().map(<[u8]>::to_vec),
            State::Dead => None,
        }
    }

    pub fn finish(&mut self) -> Result<(), JsError> {
        match std::mem::replace(&mut self.state, State::Dead) {
            State::Handshake(s) => {
                self.state = State::Transport(Box::new(s.into_transport_mode().map_err(err)?));
                Ok(())
            }
            _ => Err(JsError::new("not_handshaking")),
        }
    }
}

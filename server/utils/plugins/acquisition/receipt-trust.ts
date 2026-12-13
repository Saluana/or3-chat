interface ReceiptKey {
    readonly status: string;
    readonly publicKeyJwk: { readonly x: string };
}

// Compare decoded Ed25519 bytes. Historic JWKs can differ in metadata, field
// order or unused base64url pad bits while representing the same public key.
export function compromisedReceiptKey(key: ReceiptKey, keys: readonly ReceiptKey[]): boolean {
    const bytes = Buffer.from(key.publicKeyJwk.x, 'base64url');
    return bytes.length !== 32 || keys.some((candidate) =>
        candidate.status === 'compromised' &&
        bytes.equals(Buffer.from(candidate.publicKeyJwk.x, 'base64url'))
    );
}

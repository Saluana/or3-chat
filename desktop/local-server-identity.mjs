import { hkdfSync } from 'node:crypto';

// The supervisor and the native account sheet must agree across upgrades.
export function derive(key, purpose) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw Error('Invalid installation key');
    return Buffer.from(hkdfSync('sha256', Buffer.from(key, 'hex'), '', 'or3:mac-server:v1:' + purpose, 32)).toString('hex');
}

export function localCredentials(key, adminOnly = false) {
    const admin = { adminUsername: 'admin', adminPassword: derive(key, 'admin-password') };
    return adminOnly ? admin : {
        ...admin,
        email: 'owner-' + derive(key, 'address').slice(0, 16) + '@mac.invalid',
        password: derive(key, 'owner-password'),
    };
}

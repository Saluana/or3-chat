// Keep the compiled test server local even if background services try to dial out.
import { Socket } from 'node:net';
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof target === 'object' ? target.host : args[1];
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
        throw new Error('Writing desk only permits loopback connections.');
    }
    return connect.apply(this, args);
};

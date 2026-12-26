import { isPin } from '../contract/frames.ts';

const common = ['112233', '445566', '778899', '121314', '131313', '123321', '159753', '147258', '258369', '147852', '123654', '520131', '696969', '101010'];
/** PINs someone would try first. The host refuses them too. */
export function isEasyPin(pin: string) {
    if (!isPin(pin)) return true;
    const digits = [...pin].map(Number);
    const step = (digits[1]! - digits[0]! + 10) % 10;
    const steady = digits.every((digit, at) => at === 0 || (digit - digits[at - 1]! + 10) % 10 === step);
    // 000000, 123456, 987654 and 246802, then 121212, 123123 and 111222.
    return steady || /^(..)\1\1$|^(...)\2$|^(.)\3\3(.)\4\4$/.test(pin) || common.includes(pin);
}

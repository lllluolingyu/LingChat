declare module 'noise-handshake' {
  export default class Noise {
    constructor(pattern: 'IK', initiator: true);
    constructor(pattern: 'NNpsk0', initiator: false, pair: undefined, opts: { psk: Uint8Array });
    initialise(prologue: Uint8Array, remote?: Uint8Array): void;
    send(payload?: Uint8Array): Uint8Array;
    hash: Uint8Array;
    recv(message: Uint8Array): Uint8Array;
    complete: boolean;
    rx: Uint8Array;
    tx: Uint8Array;
  }
}
declare module 'noise-handshake/cipher.js' {
  export default class Cipher {
    constructor(key: Uint8Array);
    encrypt(message: Uint8Array): Uint8Array;
    decrypt(message: Uint8Array): Uint8Array;
  }
}
